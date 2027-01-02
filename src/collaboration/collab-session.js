import { AwarenessStore } from './awareness.js';
import {
  MESSAGE_TYPES,
  AssetTransferReassembler,
  base64ToUint8,
  createEnvelope,
  uint8ToBase64,
} from './message-protocol.js';
import { PeerSecurityManager } from './peer-security.js';
import { imageCache } from '../canvas/image-cache.js';
import { BroadcastTransport } from '../networking/broadcast-transport.js';
import { sharedIceCredentialsManager } from '../networking/ice-config.js';
import { SignalingClient } from '../networking/signaling-client.js';
import { getSignalingConfig, getSignalingHttpUrl } from '../networking/signaling-config.js';
import {
  DEFAULT_MAX_WEBRTC_PEERS,
  DEFAULT_SOFT_PEER_WARN,
  WebRTCManager,
} from '../networking/webrtc-manager.js';
import { computeAssetHash } from '../storage/persistence-adapter.js';
import { isValidAssetHash } from '../utils/validation.js';

/**
 * Coordinates real-time collaboration for the active DocStore room.
 * - Uses Yjs state vectors (sync-step-1 / sync-step-2) on join & reconnect.
 * - Only broadcasts local ('local') updates; never echoes 'remote', 'hydrate', or 'init'.
 * - Applies remote updates strictly with origin 'remote' so Y.UndoManager stays isolated.
 * - Runs BroadcastChannel same-browser fallback alongside optional WebRTC + Worker signaling.
 */
export class CollabSession {
  constructor({
    docStore,
    assetStore = null,
    signalingConfig = null,
    profile = null,
    role = 'editor',
    securityParams = null,
    hostKeypair = null,
    maxWebrtcPeers = DEFAULT_MAX_WEBRTC_PEERS,
    softPeerWarnThreshold = DEFAULT_SOFT_PEER_WARN,
    WebSocketImpl = globalThis.WebSocket,
    PeerConnectionImpl = globalThis.RTCPeerConnection,
    BroadcastChannelImpl = globalThis.BroadcastChannel,
    iceCredentialsManager = sharedIceCredentialsManager,
    fetchImpl = globalThis.fetch,
    onStatusChange = () => {},
    onAwarenessChange = () => {},
    onRemoteSync = () => {},
    onSecurityEvent = () => {},
    onPeerCapEvent = () => {},
    onError = () => {},
  }) {
    this.docStore = docStore;
    this._assetStore = assetStore;
    this._signalingConfig = signalingConfig || getSignalingConfig();
    this._securityParams = securityParams || {};
    this._maxWebrtcPeers = maxWebrtcPeers;
    this._softPeerWarnThreshold = softPeerWarnThreshold;
    this._WebSocketImpl = WebSocketImpl;
    this._PeerConnectionImpl = PeerConnectionImpl;
    this._BroadcastChannelImpl = BroadcastChannelImpl;
    this._iceCredentialsManager = iceCredentialsManager;
    this._fetchImpl = fetchImpl;

    this._onStatusChange = onStatusChange;
    this._onAwarenessChange = onAwarenessChange;
    this._onRemoteSync = onRemoteSync;
    this._onSecurityEvent = onSecurityEvent;
    this._onPeerCapEvent = onPeerCapEvent;
    this._onError = onError;

    this.awareness = new AwarenessStore({
      profile,
      onBroadcast: (payload) => {
        const envelope = createEnvelope(MESSAGE_TYPES.AWARENESS, this.peerId, payload);
        this._broadcastEnvelope(envelope);
      },
    });
    this.peerId = this.awareness.getLocalPeerId();

    this.security = new PeerSecurityManager({
      roomId: docStore.roomId,
      peerId: this.peerId,
      pinnedServerPublicKey: this._securityParams.pinnedServerPublicKey || '',
      serverPinScope: this._signalingConfig.signalingUrl || '',
    });
    this.security.setLocalRole(role);
    this._syncDocReadOnly();

    this._unsubAwareness = this.awareness.subscribe((snapshot) => {
      this._onAwarenessChange(snapshot);
      this._emitStatus();
    });

    this._unsubDocUpdate = null;
    this._broadcast = null;
    this._signaling = null;
    this._webrtc = null;

    this._signalingState = 'idle'; // 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'
    this._signalingAuthenticated = false;
    this._authRequired = false;
    this._hostKeypair = hostKeypair || null;
    this._webrtcConnectedCount = 0;
    this._webrtcDiagnostics = null;
    this._hasRuntimeTurnServer = Boolean(this._signalingConfig.hasTurnServer);
    this._iceSource = this._signalingConfig.hasTurnServer ? 'env' : 'default-stun';
    this._iceRefreshPromise = null;
    this._lastError = null;
    this._serverKeyMismatch = false;
    this._serverKeyMismatchCanOverride = false;
    this._pendingServerPublicKey = '';
    this._destroyed = false;
    this._syncedPeers = new Set();
    this._assetReassembler = new AssetTransferReassembler();
    this._pendingAssetRequests = new Set();
    this._unsubMissingAsset = imageCache.onAssetMissing((hash) => {
      this.requestAsset(hash);
    });

    this._attachDocStore(docStore);
    this._startTransports();
  }

  _syncDocReadOnly() {
    if (!this.docStore || typeof this.docStore.setReadOnly !== 'function') {
      return;
    }
    const readOnly = this.security.getLocalRole() === 'viewer' || this.security.isLockedDown();
    this.docStore.setReadOnly(readOnly);
  }

  _attachDocStore(docStore) {
    if (this._unsubDocUpdate) {
      this._unsubDocUpdate();
    }
    this.docStore = docStore;
    this._unsubDocUpdate = docStore.subscribeUpdate((update, origin) => {
      // Never re-broadcast remote CRDT updates, initial setup, or IndexedDB hydration.
      // Local Y.UndoManager emits origin === docStore.undoManager, so include it via isLocalOrigin.
      if (!docStore.isLocalOrigin(origin)) {
        return;
      }
      if (docStore.isEncrypted()) {
        if (this.security.getLocalRole() === 'viewer' || this.security.isLockedDown()) {
          return;
        }
        docStore
          .encryptUpdate(update)
          .then((cipherBytes) => {
            if (this._destroyed || this.docStore !== docStore) {
              return;
            }
            const envelope = createEnvelope(
              MESSAGE_TYPES.E2EE_YJS_UPDATE,
              this.peerId,
              uint8ToBase64(cipherBytes),
            );
            this._broadcastEnvelope(envelope);
          })
          .catch(() => {
            this._onError('Failed to encrypt outbound board update.');
          });
        return;
      }
      const envelope = createEnvelope(
        MESSAGE_TYPES.YJS_UPDATE,
        this.peerId,
        uint8ToBase64(update),
      );
      this._broadcastEnvelope(envelope);
    });
  }

  _startTransports() {
    this._stopTransports();
    this._lastError = null;
    this._webrtcConnectedCount = 0;
    this._signalingState = 'idle';

    // 1. Same-browser cross-tab fallback (BroadcastChannel)
    this._broadcast = new BroadcastTransport({
      roomId: this.docStore.roomId,
      peerId: this.peerId,
      BroadcastChannelImpl: this._BroadcastChannelImpl,
      onMessage: (message, bytes, senderId) => {
        this._handleIncomingMessage(message, bytes, senderId, 'broadcast');
      },
      onPeerLeave: (senderId) => {
        this._syncedPeers.delete(senderId);
        this.awareness.removeRemote(senderId);
      },
    });
    const broadcastOpen = this._broadcast.open();
    if (broadcastOpen) {
      this._broadcast.send(this._createSyncStep1Envelope());
      this._broadcast.send(
        createEnvelope(
          MESSAGE_TYPES.AWARENESS,
          this.peerId,
          this.awareness.buildPresencePayload(),
        ),
      );
    }

    // 2. Optional Cloudflare Worker + Durable Object WebSocket signaling + WebRTC DataChannels
    if (this._signalingConfig.isWorkerConfigured) {
      this._signaling = new SignalingClient({
        signalingUrl: this._signalingConfig.signalingUrl,
        roomId: this.docStore.roomId,
        peerId: this.peerId,
        securityParams: this._securityParams,
        WebSocketImpl: this._WebSocketImpl,
        prepareCredentials: () => this._prepareSignalingCredentials(),
        onEvent: (event) => this._handleSignalingEvent(event),
      });

      this._webrtc = new WebRTCManager({
        peerId: this.peerId,
        iceServers: this._signalingConfig.iceServers,
        PeerConnectionImpl: this._PeerConnectionImpl,
        maxPeers: this._maxWebrtcPeers,
        softPeerWarningThreshold: this._softPeerWarnThreshold,
        sendSignal: (targetId, signal) => this._signaling?.sendSignal(targetId, signal),
        onMessage: (message, bytes, senderId) => {
          this._handleIncomingMessage(message, bytes, senderId, 'webrtc');
        },
        onPeerOpen: (remotePeerId) => {
          // Mutual Peer Auth MUST finish before sending SYNC_STEP_1 or AWARENESS over WebRTC
          const authHello = this.security.createAuthHelloPayload();
          if (authHello) {
            this._webrtc?.sendToPeer(
              remotePeerId,
              createEnvelope(MESSAGE_TYPES.AUTH_HELLO, this.peerId, authHello),
            );
          }
          this._emitStatus();
        },
        onPeerClose: (remotePeerId) => {
          this.security.removePeer(remotePeerId);
          this.awareness.removeRemote(remotePeerId);
          this._emitStatus();
        },
        onStateChange: (state) => {
          this._webrtcConnectedCount = state.connectedCount;
          this._webrtcDiagnostics = state.diagnostics || null;
          this._emitStatus();
        },
        onPeerCapEvent: (capEvent) => {
          this._onPeerCapEvent(capEvent);
          this._emitStatus();
        },
        onError: (err) => {
          this._lastError = err.message || 'WebRTC connection error.';
          this._onError(this._lastError);
          this._emitStatus();
        },
      });

      if (this._hasSignalingCredential()) {
        this._authRequired = false;
        this._refreshIceServers();
        this._signaling.connect();
      } else {
        this._authRequired = true;
        this.security.initSessionIdentity().catch(() => {});
      }
    }

    this._emitStatus();
  }

  _refreshIceServers({ forceRefresh = false } = {}) {
    if (
      this._destroyed ||
      !this._signalingConfig?.isWorkerConfigured ||
      !this._webrtc?.isSupported() ||
      !this._iceCredentialsManager
    ) {
      return Promise.resolve(null);
    }

    const httpBaseUrl = getSignalingHttpUrl(this._signalingConfig.signalingUrl);
    if (!httpBaseUrl) {
      return Promise.resolve(null);
    }

    if (this._iceRefreshPromise && !forceRefresh) {
      return this._iceRefreshPromise;
    }

    const refreshTask = this._iceCredentialsManager
      .getIceServers({
        httpBaseUrl,
        roomId: this.docStore?.roomId || '',
        baseIceServers: this._signalingConfig.iceServers,
        fetchImpl: this._fetchImpl,
        forceRefresh,
      })
      .then((result) => {
        if (this._destroyed || !result) {
          return null;
        }
        this._hasRuntimeTurnServer = Boolean(result.hasTurnServer);
        this._iceSource = result.source || 'stun-fallback';
        if (this._webrtc && Array.isArray(result.iceServers) && result.iceServers.length > 0) {
          this._webrtc.setIceServers(result.iceServers);
        }
        this._emitStatus();
        return result;
      })
      .catch(() => null)
      .finally(() => {
        if (this._iceRefreshPromise === refreshTask) {
          this._iceRefreshPromise = null;
        }
      });

    this._iceRefreshPromise = refreshTask;
    return refreshTask;
  }

  _needsAsyncIceReady() {
    if (
      this._destroyed ||
      !this._signalingConfig?.isWorkerConfigured ||
      typeof this._webrtc?.isSupported !== 'function' ||
      !this._webrtc.isSupported()
    ) {
      return false;
    }
    if (this._iceRefreshPromise) {
      return true;
    }
    const httpBaseUrl = getSignalingHttpUrl(this._signalingConfig.signalingUrl);
    if (!httpBaseUrl || !this._iceCredentialsManager) {
      return false;
    }
    return !this._hasRuntimeTurnServer && !this._iceCredentialsManager.getCached(httpBaseUrl);
  }

  async _ensureIceReady() {
    if (
      this._destroyed ||
      typeof this._webrtc?.isSupported !== 'function' ||
      !this._webrtc.isSupported()
    ) {
      return;
    }
    if (this._iceRefreshPromise) {
      await this._iceRefreshPromise;
      return;
    }
    if (!this._hasRuntimeTurnServer && this._signalingConfig?.isWorkerConfigured) {
      const httpBaseUrl = getSignalingHttpUrl(this._signalingConfig.signalingUrl);
      if (httpBaseUrl && this._iceCredentialsManager && !this._iceCredentialsManager.getCached(httpBaseUrl)) {
        await this._refreshIceServers();
      }
    }
  }

  _hasSignalingCredential() {
    if (this._securityParams?.invite || this._securityParams?.ticket) {
      return true;
    }
    if (this._hostKeypair?.privateKey && this._hostKeypair?.publicKey) {
      return true;
    }
    if (this.security?.getSessionTicketEnvelope?.()) {
      return true;
    }
    return false;
  }

  async _prepareSignalingCredentials() {
    const pubkey = await this.security.initSessionIdentity();
    const ticketEnvelope = this.security.getSessionTicketEnvelope();
    if (ticketEnvelope) {
      return {
        pubkey,
        ticket: ticketEnvelope,
        invite: '',
        epoch: this.security.getCurrentEpoch(),
      };
    }
    if (this._securityParams?.invite) {
      return {
        pubkey,
        invite: this._securityParams.invite,
        ticket: '',
        epoch: this._securityParams.epoch ?? this.security.getCurrentEpoch(),
      };
    }
    if (this._hostKeypair?.privateKey && this._hostKeypair?.publicKey) {
      const epoch = this._securityParams?.epoch ?? this.security.getCurrentEpoch();
      const issued = await this.security.createHostSignedInvite(this._hostKeypair, {
        role: 'editor',
        ttlSeconds: 3600,
        epoch,
      });
      return {
        pubkey,
        invite: issued.inviteToken,
        ticket: '',
        epoch: issued.invite.epoch,
      };
    }
    return { pubkey };
  }

  _stopTransports() {
    if (this._webrtc) {
      this._webrtc.destroy();
      this._webrtc = null;
    }
    if (this._signaling) {
      this._signaling.close();
      this._signaling = null;
    }
    if (this._broadcast) {
      this._broadcast.close();
      this._broadcast = null;
    }
    this.awareness.clearRemote();
    this._syncedPeers.clear();
    this._webrtcConnectedCount = 0;
    this._webrtcDiagnostics = null;
    this._iceRefreshPromise = null;
    this._signalingState = 'idle';
    this._signalingAuthenticated = false;
    this._authRequired = false;
  }

  _handleSignalingEvent(event) {
    if (this._destroyed) {
      return;
    }

    switch (event.type) {
      case 'state':
        this._signalingState = event.state;
        this._emitStatus();
        break;
      case 'open':
        this._lastError = null;
        this._signalingAuthenticated = false;
        this._emitStatus();
        break;
      case 'auth-challenge':
        this.security
          .signServerAuthChallenge(event.challengeNonce, event.sessionId)
          .then((sig) => {
            if (!this._destroyed && sig) {
              this._signaling?.sendAuthChallengeResponse(sig);
            }
          })
          .catch(() => {});
        break;
      case 'welcome':
        this.security.processWelcomePayload(event).then(async (res) => {
          if (this._destroyed) return;
          if (!res.valid) {
            this._signalingAuthenticated = false;
            this._lastError = res.reason || 'Invalid server SessionTicket.';
            if (res.keyMismatch) {
              this._serverKeyMismatch = true;
              this._serverKeyMismatchCanOverride = Boolean(res.canOverridePin);
              this._pendingServerPublicKey = res.incomingServerPublicKey || '';
            }
            this._onError(this._lastError);
            this._signaling?.close();
            this._emitStatus();
            return;
          }
          this._signalingAuthenticated = true;
          this._authRequired = false;
          this._lastError = null;
          this._serverKeyMismatch = false;
          this._serverKeyMismatchCanOverride = false;
          this._pendingServerPublicKey = '';
          if (this._securityParams?.invite) {
            const { invite: _consumed, ...rest } = this._securityParams;
            this._securityParams = { ...rest, epoch: this.security.getCurrentEpoch() };
          }
          this._syncDocReadOnly();
          if (this.security.isLockedDown()) {
            this._onSecurityEvent({ type: 'lockdown', state: this.security.getLockdownInfo() });
          }
          const remotePeers = (event.peers || []).filter((id) => id && id !== this.peerId);
          if (remotePeers.length > 0 && this._webrtc) {
            if (this._needsAsyncIceReady()) {
              await this._ensureIceReady();
              if (this._destroyed) return;
            }
            for (const remotePeerId of remotePeers) {
              const canInitiate = this.security.getLocalRole() !== 'viewer' && !this.security.isLockedDown();
              this._webrtc?.ensurePeer(remotePeerId, { initiator: canInitiate });
            }
          }
          this._emitStatus();
        });
        break;
      case 'peer-joined':
        if (event.peerId && event.peerId !== this.peerId) {
          if (event.role) {
            this.security.setPeerRoleFromSignaling(event.peerId, event.role);
          }
          // Fix viewer-initiator bug: joining viewers cannot send offers (4403), so existing unlocked editors initiate.
          const localCanInitiate = this.security.getLocalRole() !== 'viewer' && !this.security.isLockedDown();
          const shouldInitiate = localCanInitiate && event.role === 'viewer';
          if (this._needsAsyncIceReady()) {
            this._ensureIceReady().then(() => {
              if (!this._destroyed) {
                this._webrtc?.ensurePeer(event.peerId, { initiator: shouldInitiate });
              }
            });
          } else {
            this._webrtc?.ensurePeer(event.peerId, { initiator: shouldInitiate });
          }
        }
        break;
      case 'peer-left':
        if (event.peerId) {
          this.security.removePeer(event.peerId);
          this._syncedPeers.delete(event.peerId);
          this._webrtc?.removePeer(event.peerId);
          this.awareness.removeRemote(event.peerId);
        }
        break;
      case 'signal':
        if (event.fromRole) {
          this.security.setPeerRoleFromSignaling(event.fromId, event.fromRole);
        }
        if (this._needsAsyncIceReady()) {
          this._ensureIceReady().then(() => {
            if (!this._destroyed) {
              this._webrtc?.handleSignal(event.fromId, event.signal);
            }
          });
        } else {
          this._webrtc?.handleSignal(event.fromId, event.signal);
        }
        break;
      case 'SYSTEM_LOCKDOWN':
        this.security.verifyAndApplyLockdown(event).then((res) => {
          if (this._destroyed) return;
          if (res.valid) {
            this._syncDocReadOnly();
            this._webrtc?.destroy();
            this._webrtc = null;
            this._webrtcConnectedCount = 0;
            this._webrtcDiagnostics = null;
            this._onSecurityEvent({ type: 'lockdown', state: res.state });
            this._emitStatus();
          }
        });
        break;
      case 'SYSTEM_UNLOCK':
        this.security.verifyAndClearLockdown(event).then((res) => {
          if (this._destroyed) return;
          if (res.valid) {
            this._syncDocReadOnly();
            this._onSecurityEvent({ type: 'unlock' });
            this._emitStatus();
          }
        });
        break;
      case 'security-close':
        this._webrtc?.destroy();
        this._webrtc = null;
        if (this._broadcast) {
          this._broadcast.close();
          this._broadcast = null;
        }
        this.docStore?.setReadOnly(true);
        this.awareness.clearRemote();
        this._syncedPeers.clear();
        this._webrtcConnectedCount = 0;
        this._signalingAuthenticated = false;
        this._lastError = event.reason;
        this._onSecurityEvent({ type: 'session-terminated', code: event.code, reason: event.reason });
        this._emitStatus();
        break;
      case 'error':
        if (event.message) {
          this._lastError = event.message;
          if (!event.nonFatal) {
            this._onError(event.message);
          }
          this._emitStatus();
        }
        break;
      case 'reconnecting':
        this._signalingState = 'reconnecting';
        this._signalingAuthenticated = false;
        this._lastError = event.reason || 'Reconnecting to signaling server…';
        this._emitStatus();
        break;
      case 'close':
        this._signalingState = 'closed';
        this._signalingAuthenticated = false;
        if (event.exhausted && event.reason) {
          this._lastError = event.reason;
        }
        this._emitStatus();
        break;
      default:
        break;
    }
  }

  _createSyncStep1Envelope() {
    const sv = this.docStore.encodeStateVector();
    return createEnvelope(MESSAGE_TYPES.SYNC_STEP_1, this.peerId, uint8ToBase64(sv));
  }

  _handleIncomingMessage(message, preDecodedBytes, senderId, transport) {
    if (this._destroyed || senderId === this.peerId) {
      return;
    }

    // Mutual Peer Authentication Handshake Messages
    if (message.type === MESSAGE_TYPES.AUTH_HELLO) {
      this.security.handleAuthHello(senderId, message.payload).then((res) => {
        if (this._destroyed) return;
        if (!res.valid) {
          this._webrtc?.removePeer(senderId);
          this._onSecurityEvent({ type: 'peer-auth-failed', senderId, reason: res.reason });
          return;
        }
        if (res.challenge && transport === 'webrtc') {
          this._webrtc?.sendToPeer(
            senderId,
            createEnvelope(MESSAGE_TYPES.AUTH_CHALLENGE, this.peerId, res.challenge),
          );
        }
      });
      return;
    }

    if (message.type === MESSAGE_TYPES.AUTH_CHALLENGE) {
      const chal = message.payload;
      this.security
        .signPeerPopChallenge(chal?.challengeNonce, null, chal?.sessionId)
        .then((proof) => {
          if (this._destroyed) return;
          if (proof && transport === 'webrtc') {
            this._webrtc?.sendToPeer(
              senderId,
              createEnvelope(MESSAGE_TYPES.AUTH_PROOF, this.peerId, proof),
            );
          }
        });
      return;
    }

    if (message.type === MESSAGE_TYPES.AUTH_PROOF) {
      this.security.handleAuthProof(senderId, message.payload).then((res) => {
        if (this._destroyed) return;
        if (!res.valid) {
          this._webrtc?.removePeer(senderId);
          this._onSecurityEvent({ type: 'peer-pop-failed', senderId, reason: res.reason });
          return;
        }
        // Mutual PoP complete for inbound peer: now safe to initiate Yjs sync & presence
        if (transport === 'webrtc' && !this._syncedPeers.has(senderId)) {
          this._syncedPeers.add(senderId);
          this._webrtc?.sendToPeer(senderId, this._createSyncStep1Envelope());
          this._webrtc?.sendToPeer(
            senderId,
            createEnvelope(
              MESSAGE_TYPES.AWARENESS,
              this.peerId,
              this.awareness.buildPresencePayload(),
            ),
          );
          this._emitStatus();
        }
      });
      return;
    }

    if (message.type === MESSAGE_TYPES.SYSTEM_LOCKDOWN) {
      this.security.verifyAndApplyLockdown(message.payload).then((res) => {
        if (!res.valid && !res.duplicate) {
          if (transport === 'webrtc') {
            this._webrtc?.removePeer(senderId);
          }
          this._onSecurityEvent({ type: 'fake-lockdown-rejected', senderId, reason: res.reason });
          return;
        }
        if (res.valid) {
          this._syncDocReadOnly();
          this._webrtc?.destroy();
          this._webrtc = null;
          this._webrtcConnectedCount = 0;
          this._webrtcDiagnostics = null;
          this._onSecurityEvent({ type: 'lockdown', state: res.state });
          this._emitStatus();
        }
      });
      return;
    }

    if (message.type === MESSAGE_TYPES.SYSTEM_UNLOCK) {
      this.security.verifyAndClearLockdown(message.payload).then((res) => {
        if (!res.valid && !res.duplicate) {
          if (transport === 'webrtc') {
            this._webrtc?.removePeer(senderId);
          }
          this._onSecurityEvent({ type: 'fake-unlock-rejected', senderId, reason: res.reason });
          return;
        }
        if (res.valid) {
          this._syncDocReadOnly();
          this._onSecurityEvent({ type: 'unlock' });
          this._emitStatus();
        }
      });
      return;
    }

    if (message.type === MESSAGE_TYPES.ASSET_REQUEST) {
      if (transport === 'webrtc' && !this.security.isPeerVerified(senderId)) {
        this._webrtc?.removePeer(senderId);
        return;
      }
      const hash = message.payload?.hash;
      if (isValidAssetHash(hash)) {
        this._serveAssetToPeer(senderId, hash, transport).catch(() => {});
      }
      return;
    }

    if (message.type === MESSAGE_TYPES.ASSET_META) {
      if (transport === 'webrtc' && !this.security.isPeerVerified(senderId)) {
        this._webrtc?.removePeer(senderId);
        return;
      }
      this._assetReassembler.ingestMeta(senderId, message.payload);
      return;
    }

    if (message.type === MESSAGE_TYPES.ASSET_CHUNK) {
      if (transport === 'webrtc' && !this.security.isPeerVerified(senderId)) {
        this._webrtc?.removePeer(senderId);
        return;
      }
      let decodedBytes;
      try {
        decodedBytes = preDecodedBytes || base64ToUint8(message.payload.data);
      } catch {
        this._onError('Rejected malformed asset chunk payload from peer.');
        return;
      }
      const result = this._assetReassembler.ingestChunk(senderId, message.payload, decodedBytes);
      if (result.error) {
        this._onError(result.error);
        return;
      }
      if (result.complete) {
        this._persistVerifiedIncomingAsset(senderId, result).catch(() => {});
      }
      return;
    }

    if (message.type === MESSAGE_TYPES.ASSET_NOT_FOUND) {
      const missingHash = message.payload?.hash;
      if (isValidAssetHash(missingHash)) {
        this._pendingAssetRequests.delete(missingHash);
      }
      return;
    }

    if (message.type === MESSAGE_TYPES.AWARENESS) {
      if (transport === 'webrtc' && !this.security.isPeerVerified(senderId)) {
        this._webrtc?.removePeer(senderId);
        this._onSecurityEvent({
          type: 'unauthenticated-peer-message-blocked',
          senderId,
          reason: 'Rejected awareness from unauthenticated WebRTC peer.',
        });
        return;
      }
      this.awareness.updateRemote(message.payload, { transport });
      return;
    }

    if (message.type === MESSAGE_TYPES.SYNC_STEP_1) {
      if (transport === 'webrtc' && !this.security.isPeerVerified(senderId)) {
        this._webrtc?.removePeer(senderId);
        this._onSecurityEvent({
          type: 'unauthenticated-peer-message-blocked',
          senderId,
          reason: 'Rejected SYNC_STEP_1 from unauthenticated WebRTC peer.',
        });
        return;
      }
      try {
        const remoteVector = preDecodedBytes || base64ToUint8(message.payload);
        const sendPeer = (env) => {
          if (transport === 'webrtc' && this._webrtc) {
            this._webrtc.sendToPeer(senderId, env);
          } else if (this._broadcast) {
            this._broadcast.send(env);
          }
        };

        // Read-only / Viewer peers never emit state-mutating SYNC_STEP_2 diffs outbound
        if (this.security.getLocalRole() !== 'viewer' && !this.security.isLockedDown()) {
          if (this.docStore.isEncrypted()) {
            const targetDocStore = this.docStore;
            targetDocStore
              .encodeEncryptedDiff(remoteVector)
              .then((cipherDiff) => {
                if (this._destroyed || this.docStore !== targetDocStore) return;
                sendPeer(
                  createEnvelope(
                    MESSAGE_TYPES.E2EE_SYNC_STEP_2,
                    this.peerId,
                    uint8ToBase64(cipherDiff),
                  ),
                );
              })
              .catch(() => {});
          } else {
            const diff = this.docStore.encodeStateDiff(remoteVector);
            sendPeer(
              createEnvelope(
                MESSAGE_TYPES.SYNC_STEP_2,
                this.peerId,
                uint8ToBase64(diff),
              ),
            );
          }
        }
        sendPeer(
          createEnvelope(
            MESSAGE_TYPES.AWARENESS,
            this.peerId,
            this.awareness.buildPresencePayload(),
          ),
        );

        if (!this._syncedPeers.has(senderId)) {
          this._syncedPeers.add(senderId);
          sendPeer(this._createSyncStep1Envelope());
        }
      } catch {
        this._onError('Received invalid state vector during sync handshake.');
      }
      return;
    }

    if (
      message.type === MESSAGE_TYPES.SYNC_STEP_2 ||
      message.type === MESSAGE_TYPES.YJS_UPDATE ||
      message.type === MESSAGE_TYPES.E2EE_SYNC_STEP_2 ||
      message.type === MESSAGE_TYPES.E2EE_YJS_UPDATE
    ) {
      const isEncryptedMsg =
        message.type === MESSAGE_TYPES.E2EE_SYNC_STEP_2 ||
        message.type === MESSAGE_TYPES.E2EE_YJS_UPDATE;

      // VIEWER ENFORCEMENT: Never apply Yjs state/updates sent by a peer with role 'viewer'.
      const senderRole = this.security.getPeerRole(senderId);
      if (senderRole === 'viewer') {
        if (transport === 'webrtc') {
          this._webrtc?.removePeer(senderId);
        }
        this._onSecurityEvent({
          type: 'viewer-mutation-blocked',
          senderId,
          reason: 'Blocked unauthorized Yjs mutation from Viewer peer.',
        });
        this._onError(`Blocked unauthorized mutation from viewer peer (${senderId}).`);
        return;
      }

      // BROADCASTCHANNEL WRITE-GUARD: Reject cross-tab Yjs mutations while room is in lockdown.
      if (transport === 'broadcast' && this.security.isLockedDown()) {
        this._onSecurityEvent({
          type: 'lockdown-mutation-blocked',
          senderId,
          reason: 'Blocked cross-tab Yjs mutation while security lockdown is active.',
        });
        return;
      }

      // Fail-closed over WebRTC: require verified PoP AND explicit 'editor' role
      if (transport === 'webrtc' && (!this.security.isPeerVerified(senderId) || senderRole !== 'editor')) {
        this._webrtc?.removePeer(senderId);
        this._onSecurityEvent({
          type: 'unauthenticated-peer-mutation-blocked',
          senderId,
          reason: 'Blocked Yjs mutation from unauthenticated or unverified WebRTC peer.',
        });
        this._onError(`Blocked mutation from unverified peer (${senderId}).`);
        return;
      }

      // Reject unencrypted updates when this room enforces E2EE.
      if (this.docStore.isEncrypted() && !isEncryptedMsg) {
        this._onSecurityEvent({
          type: 'e2ee-plaintext-rejected',
          senderId,
          reason: 'Blocked unencrypted Yjs update inside an E2EE-enabled room.',
        });
        return;
      }

      if (isEncryptedMsg) {
        try {
          const targetDocStore = this.docStore;
          const wireBytes = preDecodedBytes || base64ToUint8(message.payload);
          targetDocStore
            .applyEncryptedUpdate(wireBytes, 'remote')
            .then((byteLength) => {
              if (this._destroyed || this.docStore !== targetDocStore) return;
              this._onRemoteSync({ transport, senderId, byteLength, encrypted: true });
            })
            .catch(() => {
              if (this._destroyed || this.docStore !== targetDocStore) return;
              this._onSecurityEvent({
                type: 'e2ee-decrypt-failed',
                senderId,
                reason: 'Could not decrypt peer update — check room encryption key (#k=).',
              });
            });
        } catch {
          this._onSecurityEvent({
            type: 'e2ee-decrypt-failed',
            senderId,
            reason: 'Malformed encrypted peer update.',
          });
        }
        return;
      }

      try {
        const update = preDecodedBytes || base64ToUint8(message.payload);
        if (update.byteLength > 0) {
          this.docStore.applyUpdate(update, 'remote');
          if (this.docStore.doc?.store?.pendingStructs) {
            const catchup = this._createSyncStep1Envelope();
            if (transport === 'webrtc' && this._webrtc) {
              this._webrtc.sendToPeer(senderId, catchup);
            } else if (this._broadcast) {
              this._broadcast.send(catchup);
            }
          }
          this._onRemoteSync({ transport, senderId, byteLength: update.byteLength, encrypted: false });
        }
      } catch {
        this._onError('Rejected invalid remote Yjs update payload.');
      }
    }
  }

  _broadcastEnvelope(envelope) {
    if (
      (envelope.type === MESSAGE_TYPES.YJS_UPDATE ||
        envelope.type === MESSAGE_TYPES.SYNC_STEP_2 ||
        envelope.type === MESSAGE_TYPES.E2EE_YJS_UPDATE ||
        envelope.type === MESSAGE_TYPES.E2EE_SYNC_STEP_2) &&
      (this.security.getLocalRole() === 'viewer' || this.security.isLockedDown())
    ) {
      return;
    }
    if (this._broadcast?.isOpen()) {
      this._broadcast.send(envelope);
    }
    if (this._webrtc) {
      for (const peerId of this._webrtc.getConnectedPeerIds()) {
        if (this.security.isPeerVerified(peerId)) {
          this._webrtc.sendToPeer(peerId, envelope);
        }
      }
    }
  }

  setRole(role) {
    this.security.setLocalRole(role);
    this._securityParams = { ...this._securityParams, role: this.security.getLocalRole() };
    this._syncDocReadOnly();
    this._emitStatus();
  }

  setHostKeypair(keypair, { connect = true } = {}) {
    this._hostKeypair = keypair || null;
    if (keypair && connect && this._signalingConfig.isWorkerConfigured) {
      this.connectSignaling();
    } else if (!keypair && !this._hasSignalingCredential() && this._signalingConfig.isWorkerConfigured) {
      this._signaling?.close();
      this._signalingState = 'idle';
      this._signalingAuthenticated = false;
      this._authRequired = true;
      this._emitStatus();
    }
  }

  connectSignaling() {
    if (this._destroyed || !this._signalingConfig.isWorkerConfigured) {
      return false;
    }
    if (!this._hasSignalingCredential()) {
      this._authRequired = true;
      this._emitStatus();
      return false;
    }
    this._authRequired = false;
    this._lastError = null;
    if (!this._signaling) {
      this._startTransports();
      return true;
    }
    this._refreshIceServers();
    this._signaling.setSecurityParams(this._securityParams);
    return this._signaling.reconnectNow();
  }

  reconnectNow() {
    if (this._destroyed || !this._signalingConfig.isWorkerConfigured) {
      return false;
    }
    if (!this._hasSignalingCredential()) {
      return false;
    }
    return this.connectSignaling();
  }

  trustNewServerKeyAndReconnect(incomingKey = '') {
    const keyToTrust = String(incomingKey || this._pendingServerPublicKey || '').trim();
    const result = this.security.trustNewServerPublicKey(keyToTrust);
    if (!result.valid) {
      this._lastError = result.reason || 'Unable to update pinned server key.';
      this._emitStatus();
      return result;
    }
    this._serverKeyMismatch = false;
    this._serverKeyMismatchCanOverride = false;
    this._pendingServerPublicKey = '';
    this._lastError = null;
    if (this._signalingConfig.isWorkerConfigured && this._hasSignalingCredential()) {
      this.connectSignaling();
    } else {
      this._emitStatus();
    }
    return result;
  }

  setSecurityParams(nextParams, { reconnect = false } = {}) {
    if (!nextParams || typeof nextParams !== 'object') {
      return;
    }
    const existingPin = this._securityParams?.pinnedServerPublicKey;
    this._securityParams = {
      ...nextParams,
      ...(existingPin && !nextParams.pinnedServerPublicKey
        ? { pinnedServerPublicKey: existingPin }
        : {}),
    };
    if (this._securityParams.role) {
      this.security.setLocalRole(this._securityParams.role);
      this._syncDocReadOnly();
    }
    if (this._signaling) {
      this._signaling.setSecurityParams(this._securityParams);
    }
    if (
      this._signalingConfig.isWorkerConfigured &&
      (reconnect || (this._authRequired && this._hasSignalingCredential()))
    ) {
      this.connectSignaling();
    }
  }

  switchDocStore(nextDocStore, nextSecurityParams = null, options = {}) {
    if (this._destroyed) {
      return;
    }
    this._stopTransports();
    this._assetReassembler.clear();
    this._pendingAssetRequests.clear();
    this._hostKeypair = options?.hostKeypair ?? null;
    if (nextSecurityParams && typeof nextSecurityParams === 'object') {
      const existingPin = this._securityParams?.pinnedServerPublicKey;
      this._securityParams = {
        ...nextSecurityParams,
        ...(existingPin && !nextSecurityParams.pinnedServerPublicKey
          ? { pinnedServerPublicKey: existingPin }
          : {}),
      };
    }
    this._serverKeyMismatch = false;
    this._serverKeyMismatchCanOverride = false;
    this._pendingServerPublicKey = '';
    this.security.switchRoom(nextDocStore.roomId);
    if (nextSecurityParams?.role) {
      this.security.setLocalRole(nextSecurityParams.role);
    }
    this._attachDocStore(nextDocStore);
    this._syncDocReadOnly();
    this._startTransports();
  }

  updateSignalingConfig(nextConfig) {
    if (this._destroyed) {
      return;
    }
    this._signalingConfig = nextConfig || getSignalingConfig();
    this.security.setServerPinScope(this._signalingConfig.signalingUrl || '');
    this._startTransports();
  }

  setLocalCursor(worldPoint, options) {
    this.awareness.setLocalCursor(worldPoint, options);
  }

  clearLocalCursor() {
    this.awareness.clearLocalCursor();
  }

  setLocalViewport(viewportState, options) {
    this.awareness.setLocalViewport(viewportState, options);
  }

  setLocalSpotlight(enabled) {
    this.awareness.setLocalSpotlight(enabled);
  }

  isLocalSpotlight() {
    return this.awareness.isLocalSpotlight();
  }

  getParticipants() {
    return this.awareness.getParticipants();
  }

  getRemotePeers() {
    return this.awareness.getRemotePeers();
  }

  getStatus() {
    const broadcastOpen = Boolean(this._broadcast?.isOpen());
    const signalingConfigured = Boolean(this._signalingConfig.isWorkerConfigured);
    const signalingConnected = this._signalingState === 'open' && this._signalingAuthenticated;
    const webrtcPeerCount = this._webrtcConnectedCount;
    const participants = this.awareness.getParticipants();

    let mode = 'local-only';
    let label = 'Local only';
    let transport = 'none';

    if (webrtcPeerCount > 0) {
      mode = 'connected';
      label = `WebRTC live (${participants.length})`;
      transport = broadcastOpen ? 'hybrid' : 'webrtc';
    } else if (signalingConnected) {
      mode = 'connected';
      label = participants.length > 1 ? `Connected (${participants.length})` : 'Room ready';
      transport = broadcastOpen ? 'hybrid' : 'webrtc';
    } else if (
      signalingConfigured &&
      (this._signalingState === 'connecting' ||
        (this._signalingState === 'open' && !this._signalingAuthenticated))
    ) {
      mode = 'connecting';
      label = this._signalingState === 'open' ? 'Authenticating…' : 'Connecting…';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (signalingConfigured && this._signalingState === 'reconnecting') {
      mode = 'reconnecting';
      label = 'Reconnecting…';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (signalingConfigured && this._signalingState === 'closed') {
      mode = 'fallback';
      label = broadcastOpen ? 'Cross-tab only' : 'Offline';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (signalingConfigured && this._authRequired) {
      mode = broadcastOpen ? 'broadcast-only' : 'local-only';
      label = participants.length > 1 ? `Cross-tab (${participants.length})` : 'Host setup needed';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (broadcastOpen) {
      mode = 'broadcast-only';
      label = participants.length > 1 ? `Cross-tab (${participants.length})` : 'Cross-tab only';
      transport = 'broadcast';
    }

    const iceDiagnostics = this._webrtcDiagnostics || this._webrtc?.getDiagnostics?.() || null;
    let iceTransportType = 'idle';
    if (mode === 'reconnecting' || iceDiagnostics?.connectionType === 'reconnecting') {
      iceTransportType = 'reconnecting';
    } else if (webrtcPeerCount > 0) {
      if (iceDiagnostics?.connectionType === 'relay') {
        iceTransportType = 'relay';
      } else {
        iceTransportType = 'direct';
      }
    }

    const peerGuardrail = {
      activePeerCount: iceDiagnostics?.activePeerCount ?? webrtcPeerCount,
      maxPeers: iceDiagnostics?.maxPeers ?? this._maxWebrtcPeers,
      softWarnThreshold: iceDiagnostics?.softPeerWarningThreshold ?? this._softPeerWarnThreshold,
      softWarningActive: Boolean(iceDiagnostics?.softWarningActive),
      peerCapReached: Boolean(iceDiagnostics?.peerCapReached),
      state: iceDiagnostics?.peerCapReached
        ? 'capped'
        : iceDiagnostics?.softWarningActive
          ? 'warning'
          : 'ok',
    };

    return {
      roomId: this.docStore.roomId,
      mode,
      label,
      transport,
      signalingConfigured,
      signalingUrl: this._signalingConfig.signalingUrl || '',
      signalingConnected,
      signalingAuthenticated: this._signalingAuthenticated,
      authRequired: this._authRequired,
      hasTurnServer: Boolean(this._signalingConfig.hasTurnServer || this._hasRuntimeTurnServer),
      iceSource: this._iceSource,
      iceTransportType,
      iceDiagnostics,
      peerGuardrail,
      webrtcPeerCount,
      broadcastAvailable: broadcastOpen,
      participantCount: participants.length,
      participants,
      role: this.security.getLocalRole(),
      epoch: this.security.getCurrentEpoch(),
      isLockedDown: this.security.isLockedDown(),
      isEncrypted: this.docStore.isEncrypted(),
      isSpotlighting: this.awareness.isLocalSpotlight(),
      serverKeyStatus: this.security.getServerKeyStatus(),
      serverKeyMismatch: this._serverKeyMismatch,
      serverKeyMismatchCanOverride: this._serverKeyMismatchCanOverride,
      pendingServerPublicKey: this._pendingServerPublicKey,
      lastError: this._lastError,
    };
  }

  _emitStatus() {
    this._onStatusChange(this.getStatus());
  }

  async _serveAssetToPeer(senderId, hash, transport) {
    let asset = null;
    if (this._assetStore && typeof this._assetStore.getAsset === 'function') {
      asset = await this._assetStore.getAsset(hash);
    }
    if (!asset) {
      const mem = imageCache.getAssetRecord(hash);
      if (mem) {
        asset = mem;
      }
    }
    if (!asset || !(asset.bytes instanceof Uint8Array)) {
      if (transport === 'webrtc' && this._webrtc) {
        this._webrtc.sendToPeer(senderId, createEnvelope(MESSAGE_TYPES.ASSET_NOT_FOUND, this.peerId, { hash }));
      }
      return;
    }

    if (transport === 'webrtc' && this._webrtc) {
      await this._webrtc.sendAssetToPeer(senderId, {
        hash,
        mimeType: asset.mimeType,
        bytes: asset.bytes,
      });
    } else if (this._broadcast?.isOpen()) {
      const chunkSize = 10 * 1024;
      const totalChunks = Math.ceil(asset.bytes.byteLength / chunkSize);
      const transferId = `bc_${Date.now().toString(36)}_${hash.slice(0, 12)}`;
      this._broadcast.send(
        createEnvelope(MESSAGE_TYPES.ASSET_META, this.peerId, {
          transferId,
          hash,
          mimeType: asset.mimeType,
          byteLength: asset.bytes.byteLength,
          totalChunks,
        }),
      );
      for (let i = 0; i < totalChunks; i += 1) {
        const start = i * chunkSize;
        const slice = asset.bytes.subarray(start, Math.min(start + chunkSize, asset.bytes.byteLength));
        this._broadcast.send(
          createEnvelope(MESSAGE_TYPES.ASSET_CHUNK, this.peerId, {
            transferId,
            hash,
            index: i,
            totalChunks,
            data: uint8ToBase64(slice),
          }),
        );
      }
    }
  }

  async _persistVerifiedIncomingAsset(senderId, assembled) {
    const computed = await computeAssetHash(assembled.bytes).catch(() => null);
    if (!computed || computed !== assembled.hash) {
      this._onSecurityEvent({
        type: 'asset-hash-mismatch',
        senderId,
        reason: 'Rejected incoming image asset whose SHA-256 digest did not match its hash.',
      });
      this._onError('Rejected corrupted image asset from peer (SHA-256 mismatch).');
      return false;
    }

    this._pendingAssetRequests.delete(assembled.hash);
    if (this._assetStore && typeof this._assetStore.putAsset === 'function') {
      await this._assetStore.putAsset({
        bytes: assembled.bytes,
        mimeType: assembled.mimeType,
        hash: assembled.hash,
      }).catch(() => {});
    }
    await imageCache.storeAssetBytes(assembled.hash, assembled.mimeType, assembled.bytes);
    return true;
  }

  requestAsset(hash) {
    if (this._destroyed || !isValidAssetHash(hash) || this._pendingAssetRequests.has(hash)) {
      return false;
    }
    this._pendingAssetRequests.add(hash);
    const req = createEnvelope(MESSAGE_TYPES.ASSET_REQUEST, this.peerId, { hash });
    let requested = false;
    if (this._webrtc) {
      for (const peerId of this._webrtc.getConnectedPeerIds()) {
        if (this.security.isPeerVerified(peerId) && this._webrtc.sendToPeer(peerId, req)) {
          requested = true;
        }
      }
    }
    if (this._broadcast?.isOpen()) {
      this._broadcast.send(req);
      requested = true;
    }
    if (!requested) {
      this._pendingAssetRequests.delete(hash);
    }
    return requested;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._unsubMissingAsset?.();
    this._unsubMissingAsset = null;
    this._assetReassembler.clear();
    this._pendingAssetRequests.clear();
    this._stopTransports();
    if (this._unsubDocUpdate) {
      this._unsubDocUpdate();
      this._unsubDocUpdate = null;
    }
    if (this._unsubAwareness) {
      this._unsubAwareness();
      this._unsubAwareness = null;
    }
    this.awareness.destroy();
  }
}
