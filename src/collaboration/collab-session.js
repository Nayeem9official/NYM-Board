import { AwarenessStore } from './awareness.js';
import {
  MESSAGE_TYPES,
  base64ToUint8,
  createEnvelope,
  uint8ToBase64,
} from './message-protocol.js';
import { BroadcastTransport } from '../networking/broadcast-transport.js';
import { SignalingClient } from '../networking/signaling-client.js';
import { getSignalingConfig } from '../networking/signaling-config.js';
import { WebRTCManager } from '../networking/webrtc-manager.js';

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
    signalingConfig = null,
    profile = null,
    WebSocketImpl = globalThis.WebSocket,
    PeerConnectionImpl = globalThis.RTCPeerConnection,
    BroadcastChannelImpl = globalThis.BroadcastChannel,
    onStatusChange = () => {},
    onAwarenessChange = () => {},
    onRemoteSync = () => {},
    onError = () => {},
  }) {
    this.docStore = docStore;
    this._signalingConfig = signalingConfig || getSignalingConfig();
    this._WebSocketImpl = WebSocketImpl;
    this._PeerConnectionImpl = PeerConnectionImpl;
    this._BroadcastChannelImpl = BroadcastChannelImpl;

    this._onStatusChange = onStatusChange;
    this._onAwarenessChange = onAwarenessChange;
    this._onRemoteSync = onRemoteSync;
    this._onError = onError;

    this.awareness = new AwarenessStore({
      profile,
      onBroadcast: (payload) => {
        const envelope = createEnvelope(MESSAGE_TYPES.AWARENESS, this.peerId, payload);
        this._broadcastEnvelope(envelope);
      },
    });
    this.peerId = this.awareness.getLocalPeerId();

    this._unsubAwareness = this.awareness.subscribe((snapshot) => {
      this._onAwarenessChange(snapshot);
      this._emitStatus();
    });

    this._unsubDocUpdate = null;
    this._broadcast = null;
    this._signaling = null;
    this._webrtc = null;

    this._signalingState = 'idle'; // 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'
    this._webrtcConnectedCount = 0;
    this._lastError = null;
    this._destroyed = false;
    this._syncedPeers = new Set();

    this._attachDocStore(docStore);
    this._startTransports();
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
        WebSocketImpl: this._WebSocketImpl,
        onEvent: (event) => this._handleSignalingEvent(event),
      });

      this._webrtc = new WebRTCManager({
        peerId: this.peerId,
        iceServers: this._signalingConfig.iceServers,
        PeerConnectionImpl: this._PeerConnectionImpl,
        sendSignal: (targetId, signal) => this._signaling?.sendSignal(targetId, signal),
        onMessage: (message, bytes, senderId) => {
          this._handleIncomingMessage(message, bytes, senderId, 'webrtc');
        },
        onPeerOpen: (remotePeerId) => {
          this._webrtc?.sendToPeer(remotePeerId, this._createSyncStep1Envelope());
          this._webrtc?.sendToPeer(
            remotePeerId,
            createEnvelope(
              MESSAGE_TYPES.AWARENESS,
              this.peerId,
              this.awareness.buildPresencePayload(),
            ),
          );
          this._emitStatus();
        },
        onPeerClose: (remotePeerId) => {
          this.awareness.removeRemote(remotePeerId);
          this._emitStatus();
        },
        onStateChange: (state) => {
          this._webrtcConnectedCount = state.connectedCount;
          this._emitStatus();
        },
        onError: (err) => {
          this._lastError = err.message || 'WebRTC connection error.';
          this._onError(this._lastError);
          this._emitStatus();
        },
      });

      this._signaling.connect();
    }

    this._emitStatus();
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
    this._signalingState = 'idle';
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
        this._emitStatus();
        break;
      case 'welcome':
        for (const remotePeerId of event.peers || []) {
          if (remotePeerId !== this.peerId) {
            // Existing room members wait or initiate deterministically to minimize glare.
            this._webrtc?.ensurePeer(remotePeerId, { initiator: true });
          }
        }
        break;
      case 'peer-joined':
        if (event.peerId && event.peerId !== this.peerId) {
          this._webrtc?.ensurePeer(event.peerId, { initiator: false });
        }
        break;
      case 'peer-left':
        if (event.peerId) {
          this._syncedPeers.delete(event.peerId);
          this._webrtc?.removePeer(event.peerId);
          this.awareness.removeRemote(event.peerId);
        }
        break;
      case 'signal':
        this._webrtc?.handleSignal(event.fromId, event.signal);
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
        this._lastError = event.reason || 'Reconnecting to signaling server…';
        this._emitStatus();
        break;
      case 'close':
        this._signalingState = 'closed';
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

    if (message.type === MESSAGE_TYPES.AWARENESS) {
      this.awareness.updateRemote(message.payload, { transport });
      return;
    }

    if (message.type === MESSAGE_TYPES.SYNC_STEP_1) {
      try {
        const remoteVector = preDecodedBytes || base64ToUint8(message.payload);
        const diff = this.docStore.encodeStateDiff(remoteVector);
        const reply = createEnvelope(
          MESSAGE_TYPES.SYNC_STEP_2,
          this.peerId,
          uint8ToBase64(diff),
        );
        const sendPeer = (env) => {
          if (transport === 'webrtc' && this._webrtc) {
            this._webrtc.sendToPeer(senderId, env);
          } else if (this._broadcast) {
            this._broadcast.send(env);
          }
        };

        sendPeer(reply);
        sendPeer(
          createEnvelope(
            MESSAGE_TYPES.AWARENESS,
            this.peerId,
            this.awareness.buildPresencePayload(),
          ),
        );

        // Complete the Yjs sync handshake bidirectionally so we also learn
        // this peer's initial clock vector (e.g. from local 'init'/'hydrate' ops).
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
      message.type === MESSAGE_TYPES.YJS_UPDATE
    ) {
      try {
        const update = preDecodedBytes || base64ToUint8(message.payload);
        if (update.byteLength > 0) {
          this.docStore.applyUpdate(update, 'remote');
          // Self-heal if Yjs parked this delta due to a missing earlier clock range.
          if (this.docStore.doc?.store?.pendingStructs) {
            const catchup = this._createSyncStep1Envelope();
            if (transport === 'webrtc' && this._webrtc) {
              this._webrtc.sendToPeer(senderId, catchup);
            } else if (this._broadcast) {
              this._broadcast.send(catchup);
            }
          }
          this._onRemoteSync({ transport, senderId, byteLength: update.byteLength });
        }
      } catch {
        this._onError('Rejected invalid remote Yjs update payload.');
      }
    }
  }

  _broadcastEnvelope(envelope) {
    if (this._broadcast?.isOpen()) {
      this._broadcast.send(envelope);
    }
    if (this._webrtc) {
      this._webrtc.broadcast(envelope);
    }
  }

  switchDocStore(nextDocStore) {
    if (this._destroyed) {
      return;
    }
    this._stopTransports();
    this._attachDocStore(nextDocStore);
    this._startTransports();
  }

  updateSignalingConfig(nextConfig) {
    if (this._destroyed) {
      return;
    }
    this._signalingConfig = nextConfig || getSignalingConfig();
    this._startTransports();
  }

  setLocalCursor(worldPoint) {
    this.awareness.setLocalCursor(worldPoint);
  }

  clearLocalCursor() {
    this.awareness.clearLocalCursor();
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
    const signalingConnected = this._signalingState === 'open';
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
    } else if (signalingConfigured && this._signalingState === 'connecting') {
      mode = 'connecting';
      label = 'Connecting…';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (signalingConfigured && this._signalingState === 'reconnecting') {
      mode = 'reconnecting';
      label = 'Reconnecting…';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (signalingConfigured && this._signalingState === 'closed') {
      mode = 'fallback';
      label = broadcastOpen ? 'Cross-tab only' : 'Offline';
      transport = broadcastOpen ? 'broadcast' : 'none';
    } else if (broadcastOpen) {
      mode = 'broadcast-only';
      label = participants.length > 1 ? `Cross-tab (${participants.length})` : 'Cross-tab only';
      transport = 'broadcast';
    }

    return {
      roomId: this.docStore.roomId,
      mode,
      label,
      transport,
      signalingConfigured,
      signalingUrl: this._signalingConfig.signalingUrl || '',
      signalingConnected,
      hasTurnServer: Boolean(this._signalingConfig.hasTurnServer),
      webrtcPeerCount,
      broadcastAvailable: broadcastOpen,
      participantCount: participants.length,
      participants,
      lastError: this._lastError,
    };
  }

  _emitStatus() {
    this._onStatusChange(this.getStatus());
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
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
