import {
  MESSAGE_TYPES,
  MAX_ASSET_CHUNK_RAW_BYTES,
  ChunkReassembler,
  MessageDeduplicator,
  createEnvelope,
  createMessageId,
  encodeForDataChannel,
  uint8ToBase64,
  validateProtocolMessage,
} from '../collaboration/message-protocol.js';
import { ALLOWED_IMAGE_MIME_TYPES, MAX_ASSET_BYTES, isValidAssetHash } from '../utils/validation.js';

export const DATA_CHANNEL_LABEL = 'nym-sync';
export const DEFAULT_PEER_TIMEOUT_MS = 12000;
export const DEFAULT_PEER_RECONNECT_MAX = 3;
export const DEFAULT_PEER_RECONNECT_BASE_MS = 1500;
export const DEFAULT_BUFFERED_AMOUNT_HIGH_WATER = 64 * 1024;
export const DEFAULT_BUFFERED_AMOUNT_LOW_WATER = 16 * 1024;
export const DEFAULT_ICE_RESTART_MAX = 2;
export const DEFAULT_ICE_RESTART_DELAY_MS = 1200;
export const DEFAULT_ICE_RESTART_COOLDOWN_MS = 2500;
export const DEFAULT_SOFT_PEER_WARN = 12;
export const DEFAULT_MAX_WEBRTC_PEERS = 15;
export const ASSET_RAW_CHUNK_BYTES = MAX_ASSET_CHUNK_RAW_BYTES;

const ALLOWED_ASSET_MIME_SET = new Set(ALLOWED_IMAGE_MIME_TYPES);

/**
 * Waits until a WebRTC DataChannel drains below lowWater bytes so large chunked
 * transfers respect SCTP backpressure without overflowing browser send buffers.
 */
export function waitForChannelDrain(
  channel,
  {
    lowWater = DEFAULT_BUFFERED_AMOUNT_LOW_WATER,
    timeoutMs = 5000,
  } = {},
) {
  if (!channel || channel.readyState !== 'open') {
    return Promise.resolve(false);
  }
  const currentBuffered = Number(channel.bufferedAmount || 0);
  if (currentBuffered <= lowWater) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;

    const cleanup = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (typeof channel.removeEventListener === 'function') {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
      }
    };

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };

    const onLow = () => finish(channel.readyState === 'open');
    const onClose = () => finish(false);

    if (typeof channel.bufferedAmountLowThreshold === 'number' || 'bufferedAmountLowThreshold' in channel) {
      channel.bufferedAmountLowThreshold = lowWater;
    }

    if (typeof channel.addEventListener === 'function') {
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
    }

    // Fallback poll keeps environments without bufferedamountlow events responsive.
    pollTimer = setInterval(() => {
      if (channel.readyState !== 'open') {
        finish(false);
      } else if (Number(channel.bufferedAmount || 0) <= lowWater) {
        finish(true);
      }
    }, 15);

    timeoutTimer = setTimeout(() => {
      finish(channel.readyState === 'open' && Number(channel.bufferedAmount || 0) <= lowWater * 4);
    }, timeoutMs);
  });
}

/**
 * Manages WebRTC DataChannel peer-to-peer mesh connections for a single room.
 * Handles polite-peer glare resolution, ICE buffering, chunked message transport,
 * deduplication, timeouts, bounded reconnection backoff, and full resource cleanup.
 */
export class WebRTCManager {
  constructor({
    peerId,
    iceServers = [],
    sendSignal,
    PeerConnectionImpl = globalThis.RTCPeerConnection,
    connectionTimeoutMs = DEFAULT_PEER_TIMEOUT_MS,
    maxReconnectAttempts = DEFAULT_PEER_RECONNECT_MAX,
    maxIceRestartAttempts = DEFAULT_ICE_RESTART_MAX,
    iceRestartDelayMs = DEFAULT_ICE_RESTART_DELAY_MS,
    iceRestartCooldownMs = DEFAULT_ICE_RESTART_COOLDOWN_MS,
    reconnectBaseMs = DEFAULT_PEER_RECONNECT_BASE_MS,
    softPeerWarningThreshold = DEFAULT_SOFT_PEER_WARN,
    maxPeers = DEFAULT_MAX_WEBRTC_PEERS,
    onMessage = () => {},
    onPeerOpen = () => {},
    onPeerClose = () => {},
    onStateChange = () => {},
    onPeerCapEvent = () => {},
    onError = () => {},
  }) {
    this.peerId = peerId;
    this.iceServers = iceServers;
    this._sendSignal = sendSignal;
    this._RTCPeerConnection = PeerConnectionImpl;
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.maxIceRestartAttempts = maxIceRestartAttempts;
    this.iceRestartDelayMs = iceRestartDelayMs;
    this.iceRestartCooldownMs = iceRestartCooldownMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.softPeerWarningThreshold = Math.max(0, Number(softPeerWarningThreshold) || 0);
    this.maxPeers = Math.max(0, Number(maxPeers) || 0);
    this._onMessage = onMessage;
    this._onPeerOpen = onPeerOpen;
    this._onPeerClose = onPeerClose;
    this._onStateChange = onStateChange;
    this._onPeerCapEvent = onPeerCapEvent;
    this._onError = onError;

    this._peers = new Map();
    this._reassembler = new ChunkReassembler();
    this._dedupe = new MessageDeduplicator(2048);
    this._warnedSoftCap = false;
    this._peerCapHit = false;
    this._destroyed = false;
  }

  isSupported() {
    return typeof this._RTCPeerConnection === 'function';
  }

  setIceServers(nextIceServers) {
    this.iceServers = Array.isArray(nextIceServers) ? nextIceServers : [];
    for (const entry of this._peers.values()) {
      if (entry.pc && typeof entry.pc.setConfiguration === 'function') {
        try {
          entry.pc.setConfiguration({ iceServers: this.iceServers });
        } catch {
          // Some browsers restrict setConfiguration changes while closing; ignore safely.
        }
      }
    }
  }

  getConnectedPeerIds() {
    const ids = [];
    for (const [id, entry] of this._peers.entries()) {
      if (entry.state === 'connected') {
        ids.push(id);
      }
    }
    return ids;
  }

  getPeerStates() {
    const states = {};
    for (const [id, entry] of this._peers.entries()) {
      states[id] = entry.state;
    }
    return states;
  }

  getDiagnostics() {
    const peers = {};
    let connectedCount = 0;
    let reconnectingCount = 0;
    let relayCount = 0;
    let directCount = 0;
    let iceConnectionState = 'new';
    let iceGatheringState = 'new';

    for (const [id, entry] of this._peers.entries()) {
      const peerIceState = entry.iceConnectionState || entry.pc?.iceConnectionState || 'new';
      const peerGatherState = entry.iceGatheringState || entry.pc?.iceGatheringState || 'new';
      const transportType = entry.transportType || 'unknown';
      peers[id] = {
        state: entry.state,
        iceConnectionState: peerIceState,
        iceGatheringState: peerGatherState,
        transportType,
        iceRestartAttempts: entry.iceRestartAttempts || 0,
      };
      if (entry.state === 'connected') {
        connectedCount += 1;
        if (transportType === 'relay') {
          relayCount += 1;
        } else if (transportType === 'direct') {
          directCount += 1;
        }
      } else if (
        entry.state === 'disconnected' ||
        peerIceState === 'disconnected' ||
        entry.iceRestartAttempts > 0
      ) {
        reconnectingCount += 1;
      }
      if (peerIceState !== 'new') {
        iceConnectionState = peerIceState;
      }
      if (peerGatherState !== 'new') {
        iceGatheringState = peerGatherState;
      }
    }

    let connectionType = 'idle';
    if (connectedCount > 0) {
      if (relayCount > 0) {
        connectionType = 'relay';
      } else if (directCount > 0) {
        connectionType = 'direct';
      } else {
        connectionType = 'connected';
      }
    } else if (reconnectingCount > 0) {
      connectionType = 'reconnecting';
    } else if (this._peers.size > 0) {
      connectionType = 'connecting';
    }

    const activePeerCount = this._peers.size;
    const softWarningActive =
      this.softPeerWarningThreshold > 0 && activePeerCount >= this.softPeerWarningThreshold;
    const peerCapReached =
      this._peerCapHit || (this.maxPeers > 0 && activePeerCount >= this.maxPeers);

    return {
      connectionType,
      iceConnectionState,
      iceGatheringState,
      connectedCount,
      relayCount,
      directCount,
      reconnectingCount,
      activePeerCount,
      maxPeers: this.maxPeers,
      softPeerWarningThreshold: this.softPeerWarningThreshold,
      softWarningActive,
      peerCapReached,
      peers,
    };
  }

  _isPolite(remotePeerId) {
    return this.peerId > remotePeerId;
  }

  _emitStateChange() {
    this._onStateChange({
      connectedCount: this.getConnectedPeerIds().length,
      totalPeers: this._peers.size,
      peers: this.getPeerStates(),
      diagnostics: this.getDiagnostics(),
    });
  }

  ensurePeer(remotePeerId, { initiator = false } = {}) {
    if (this._destroyed || !this.isSupported() || !remotePeerId || remotePeerId === this.peerId) {
      return null;
    }

    let priorAttempts = 0;
    const existing = this._peers.get(remotePeerId);
    if (existing) {
      if (existing.pc) {
        return existing;
      }
      // Replace pending reconnect placeholder so incoming signals or manual retries work immediately.
      priorAttempts = existing.reconnectAttempts || 0;
      this._clearReconnectTimer(existing);
      this._peers.delete(remotePeerId);
    }

    if (this.maxPeers > 0 && this._peers.size >= this.maxPeers) {
      this._peerCapHit = true;
      this._onPeerCapEvent({
        type: 'peer-cap-reached',
        activePeers: this._peers.size,
        maxPeers: this.maxPeers,
        softWarnThreshold: this.softPeerWarningThreshold,
        remotePeerId,
      });
      this._emitStateChange();
      return null;
    }

    const pc = new this._RTCPeerConnection({ iceServers: this.iceServers });
    const entry = {
      remotePeerId,
      pc,
      channel: null,
      state: 'connecting',
      iceConnectionState: pc.iceConnectionState || 'new',
      iceGatheringState: pc.iceGatheringState || 'new',
      transportType: 'unknown',
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      timeoutTimer: null,
      reconnectTimer: null,
      iceRestartTimer: null,
      iceRestartAttempts: 0,
      lastIceRestartAt: 0,
      reconnectAttempts: priorAttempts,
      manualClose: false,
      listeners: [],
    };

    this._peers.set(remotePeerId, entry);
    this._attachPeerConnectionListeners(entry);
    this._armConnectionTimeout(entry);

    const activePeers = this._peers.size;
    if (this.maxPeers > 0 && activePeers >= this.maxPeers) {
      this._peerCapHit = true;
    }
    if (
      this.softPeerWarningThreshold > 0 &&
      activePeers >= this.softPeerWarningThreshold &&
      !this._warnedSoftCap
    ) {
      this._warnedSoftCap = true;
      this._onPeerCapEvent({
        type: 'peer-soft-warning',
        activePeers,
        maxPeers: this.maxPeers,
        softWarnThreshold: this.softPeerWarningThreshold,
        remotePeerId,
      });
    }

    if (initiator) {
      const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, {
        ordered: true,
      });
      this._attachDataChannel(entry, channel);
      this._initiateOffer(entry);
    }

    this._emitStateChange();
    return entry;
  }

  _bindListener(entry, target, eventName, handler) {
    target.addEventListener(eventName, handler);
    entry.listeners.push(() => target.removeEventListener(eventName, handler));
  }

  _attachPeerConnectionListeners(entry) {
    const { pc, remotePeerId } = entry;

    this._bindListener(entry, pc, 'icecandidate', (event) => {
      if (event.candidate && !this._destroyed) {
        this._sendSignal(remotePeerId, {
          type: 'ice-candidate',
          candidate: event.candidate,
        });
      }
    });

    this._bindListener(entry, pc, 'icegatheringstatechange', () => {
      entry.iceGatheringState = pc.iceGatheringState || 'new';
      this._emitStateChange();
    });

    this._bindListener(entry, pc, 'iceconnectionstatechange', () => {
      const iceState = pc.iceConnectionState || 'new';
      entry.iceConnectionState = iceState;

      if (iceState === 'connected' || iceState === 'completed') {
        this._clearIceRestartTimer(entry);
        entry.iceRestartAttempts = 0;
        if (entry.channel && entry.channel.readyState === 'open') {
          this._setPeerState(entry, 'connected');
        }
        this._refreshPeerTransportStats(entry);
        this._emitStateChange();
        return;
      }

      if (iceState === 'disconnected') {
        if (entry.state === 'connected') {
          entry.state = 'disconnected';
        }
        this._scheduleIceRestart(entry);
        this._emitStateChange();
        return;
      }

      if (iceState === 'failed') {
        this._clearIceRestartTimer(entry);
        if (entry.iceRestartAttempts < this.maxIceRestartAttempts) {
          this._attemptIceRestart(entry);
          this._emitStateChange();
        } else {
          this._handlePeerDrop(entry, 'ICE connection failed.');
        }
        return;
      }

      this._emitStateChange();
    });

    this._bindListener(entry, pc, 'datachannel', (event) => {
      if (event.channel && event.channel.label === DATA_CHANNEL_LABEL) {
        this._attachDataChannel(entry, event.channel);
      }
    });

    this._bindListener(entry, pc, 'connectionstatechange', () => {
      const connState = pc.connectionState;
      if (connState === 'connected') {
        this._clearTimeout(entry);
        this._clearIceRestartTimer(entry);
        entry.reconnectAttempts = 0;
        entry.iceRestartAttempts = 0;
        if (entry.channel && entry.channel.readyState === 'open') {
          this._setPeerState(entry, 'connected');
        }
        this._refreshPeerTransportStats(entry);
      } else if (connState === 'failed' || connState === 'closed') {
        this._handlePeerDrop(entry, `Peer connection ${connState}.`);
      } else if (connState === 'disconnected') {
        this._setPeerState(entry, 'disconnected');
      }
    });
  }

  _attachDataChannel(entry, channel) {
    if (entry.channel === channel) {
      return;
    }
    entry.channel = channel;

    const onOpen = () => {
      this._clearTimeout(entry);
      this._clearIceRestartTimer(entry);
      entry.reconnectAttempts = 0;
      entry.iceRestartAttempts = 0;
      this._setPeerState(entry, 'connected');
      this._refreshPeerTransportStats(entry);
      this._onPeerOpen(entry.remotePeerId);
    };

    const onMessage = (event) => {
      this._handleDataChannelMessage(entry.remotePeerId, event.data);
    };

    const onClose = () => {
      if (!entry.manualClose && !this._destroyed) {
        this._handlePeerDrop(entry, 'DataChannel closed.');
      }
    };

    const onError = () => {
      this._onError({
        remotePeerId: entry.remotePeerId,
        message: 'WebRTC DataChannel error.',
      });
    };

    this._bindListener(entry, channel, 'open', onOpen);
    this._bindListener(entry, channel, 'message', onMessage);
    this._bindListener(entry, channel, 'close', onClose);
    this._bindListener(entry, channel, 'error', onError);

    if (channel.readyState === 'open') {
      onOpen();
    }
  }

  async _initiateOffer(entry, { iceRestart = false } = {}) {
    const { pc, remotePeerId } = entry;
    try {
      entry.makingOffer = true;
      const offer = iceRestart ? await pc.createOffer({ iceRestart: true }) : await pc.createOffer();
      if (this._destroyed || entry.manualClose || this._peers.get(remotePeerId) !== entry) {
        return;
      }
      await pc.setLocalDescription(offer);
      this._sendSignal(remotePeerId, {
        type: 'offer',
        sdp: pc.localDescription,
      });
    } catch (error) {
      this._onError({
        remotePeerId,
        message: error?.message || 'Failed to create WebRTC offer.',
      });
      this._handlePeerDrop(entry, 'Offer negotiation failed.');
    } finally {
      entry.makingOffer = false;
    }
  }

  _clearIceRestartTimer(entry) {
    if (entry.iceRestartTimer !== null) {
      clearTimeout(entry.iceRestartTimer);
      entry.iceRestartTimer = null;
    }
  }

  _scheduleIceRestart(entry, overrideDelayMs = null) {
    if (
      this._destroyed ||
      entry.manualClose ||
      entry.iceRestartTimer !== null ||
      entry.iceRestartAttempts >= this.maxIceRestartAttempts
    ) {
      return;
    }
    const elapsed = entry.lastIceRestartAt > 0 ? Date.now() - entry.lastIceRestartAt : Infinity;
    const cooldownRemaining =
      elapsed < this.iceRestartCooldownMs ? this.iceRestartCooldownMs - elapsed : 0;
    const delayMs = Math.max(overrideDelayMs ?? this.iceRestartDelayMs, cooldownRemaining);

    entry.iceRestartTimer = setTimeout(() => {
      entry.iceRestartTimer = null;
      if (this._destroyed || entry.manualClose || this._peers.get(entry.remotePeerId) !== entry) {
        return;
      }
      const iceState = entry.iceConnectionState || entry.pc?.iceConnectionState;
      if (iceState === 'disconnected' || iceState === 'failed') {
        this._attemptIceRestart(entry);
      }
    }, delayMs);
  }

  async _attemptIceRestart(entry) {
    const { pc, remotePeerId } = entry;
    if (
      this._destroyed ||
      entry.manualClose ||
      !pc ||
      this._peers.get(remotePeerId) !== entry ||
      entry.iceRestartAttempts >= this.maxIceRestartAttempts
    ) {
      return false;
    }

    const elapsed = entry.lastIceRestartAt > 0 ? Date.now() - entry.lastIceRestartAt : Infinity;
    if (entry.lastIceRestartAt > 0 && elapsed < this.iceRestartCooldownMs) {
      this._scheduleIceRestart(entry, this.iceRestartCooldownMs - elapsed);
      return false;
    }

    entry.iceRestartAttempts += 1;
    entry.lastIceRestartAt = Date.now();

    if (typeof pc.restartIce === 'function') {
      try {
        pc.restartIce();
      } catch {
        // Ignore restartIce errors on partially closed connections.
      }
    }

    if (!entry.makingOffer && (pc.signalingState === 'stable' || !this._isPolite(remotePeerId))) {
      await this._initiateOffer(entry, { iceRestart: true });
    }
    this._emitStateChange();
    return true;
  }

  async _refreshPeerTransportStats(entry) {
    const { pc } = entry;
    if (
      this._destroyed ||
      entry.manualClose ||
      !pc ||
      typeof pc.getStats !== 'function' ||
      this._peers.get(entry.remotePeerId) !== entry
    ) {
      return;
    }

    try {
      const report = await pc.getStats();
      if (!report || this._destroyed || entry.manualClose || this._peers.get(entry.remotePeerId) !== entry) {
        return;
      }

      const byId = new Map();
      const entries = typeof report.values === 'function' ? report.values() : Object.values(report);
      for (const stat of entries) {
        if (stat && stat.id) {
          byId.set(stat.id, stat);
        }
      }

      let selectedPair = null;
      for (const stat of byId.values()) {
        if (stat.type === 'candidate-pair' && (stat.nominated || stat.state === 'succeeded')) {
          if (!selectedPair || stat.nominated) {
            selectedPair = stat;
          }
        }
      }
      if (!selectedPair) {
        return;
      }

      const localCandidate = byId.get(selectedPair.localCandidateId);
      const remoteCandidate = byId.get(selectedPair.remoteCandidateId);
      const localType = String(localCandidate?.candidateType || '').toLowerCase();
      const remoteType = String(remoteCandidate?.candidateType || '').toLowerCase();

      let nextType = entry.transportType || 'unknown';
      if (localType === 'relay' || remoteType === 'relay') {
        nextType = 'relay';
      } else if (localType || remoteType) {
        nextType = 'direct';
      }

      if (nextType !== entry.transportType) {
        entry.transportType = nextType;
        this._emitStateChange();
      }
    } catch {
      // Ignore getStats errors across browsers or test mocks.
    }
  }

  async handleSignal(remotePeerId, signal) {
    if (this._destroyed || !this.isSupported() || !signal || typeof signal !== 'object') {
      return;
    }

    const entry = this.ensurePeer(remotePeerId, { initiator: false });
    if (!entry) {
      return;
    }
    const { pc } = entry;

    try {
      if (signal.type === 'offer') {
        const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
        entry.ignoreOffer = !this._isPolite(remotePeerId) && offerCollision;
        if (entry.ignoreOffer) {
          return;
        }

        if (offerCollision && pc.signalingState !== 'stable') {
          await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
        }
        await pc.setRemoteDescription(signal.sdp);
        await this._flushPendingCandidates(entry);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this._sendSignal(remotePeerId, {
          type: 'answer',
          sdp: pc.localDescription,
        });
        return;
      }

      if (signal.type === 'answer') {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(signal.sdp);
          await this._flushPendingCandidates(entry);
        }
        return;
      }

      if (signal.type === 'ice-candidate' && signal.candidate) {
        if (pc.remoteDescription) {
          await pc.addIceCandidate(signal.candidate);
        } else {
          if (entry.pendingCandidates.length < 64) {
            entry.pendingCandidates.push(signal.candidate);
          }
        }
      }
    } catch (error) {
      if (!entry.ignoreOffer) {
        this._onError({
          remotePeerId,
          message: error?.message || 'WebRTC signaling negotiation error.',
        });
      }
    }
  }

  async _flushPendingCandidates(entry) {
    const queue = entry.pendingCandidates;
    entry.pendingCandidates = [];
    for (const candidate of queue) {
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates during renegotiation.
      }
    }
  }

  _handleDataChannelMessage(remotePeerId, rawData) {
    if (typeof rawData !== 'string') {
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      this._onError({ remotePeerId, message: 'Dropped malformed DataChannel JSON.' });
      return;
    }

    const check = validateProtocolMessage(parsed);
    if (!check.valid) {
      this._onError({ remotePeerId, message: check.reason });
      return;
    }

    if (check.message.senderId !== remotePeerId) {
      this._onError({ remotePeerId, message: 'Dropped DataChannel message with mismatched senderId.' });
      return;
    }

    if (this._dedupe.markAndCheck(check.message.msgId)) {
      return;
    }

    if (check.message.type === MESSAGE_TYPES.CHUNK) {
      const result = this._reassembler.ingest(check.message);
      if (result.error) {
        this._onError({ remotePeerId, message: result.error });
        return;
      }
      if (!result.complete) {
        return;
      }
      const assembledCheck = validateProtocolMessage(result.message);
      if (!assembledCheck.valid) {
        this._onError({ remotePeerId, message: assembledCheck.reason });
        return;
      }
      if (assembledCheck.message.senderId !== remotePeerId) {
        this._onError({ remotePeerId, message: 'Dropped reassembled DataChannel message with mismatched senderId.' });
        return;
      }
      if (this._dedupe.markAndCheck(assembledCheck.message.msgId)) {
        return;
      }
      this._onMessage(assembledCheck.message, assembledCheck.bytes ?? null, remotePeerId);
      return;
    }

    this._onMessage(check.message, check.bytes ?? null, remotePeerId);
  }

  sendToPeer(remotePeerId, envelope) {
    const entry = this._peers.get(remotePeerId);
    if (!entry || !entry.channel || entry.channel.readyState !== 'open') {
      return false;
    }

    let frames;
    try {
      frames = encodeForDataChannel(envelope);
    } catch (error) {
      this._onError({ remotePeerId, message: error.message });
      return false;
    }

    try {
      for (const frame of frames) {
        entry.channel.send(frame);
      }
      return true;
    } catch {
      this._handlePeerDrop(entry, 'Failed to send over DataChannel.');
      return false;
    }
  }

  broadcast(envelope) {
    let sentCount = 0;
    for (const remotePeerId of this.getConnectedPeerIds()) {
      if (this.sendToPeer(remotePeerId, envelope)) {
        sentCount += 1;
      }
    }
    return sentCount;
  }

  /**
   * Streams a large binary asset over a peer DataChannel in paced 10 KB chunks,
   * applying bufferedAmount backpressure so messages stay well below SCTP limits.
   */
  async sendAssetToPeer(
    remotePeerId,
    {
      hash,
      mimeType,
      bytes,
      transferId = createMessageId(this.peerId),
      chunkSize = ASSET_RAW_CHUNK_BYTES,
      highWater = DEFAULT_BUFFERED_AMOUNT_HIGH_WATER,
      lowWater = DEFAULT_BUFFERED_AMOUNT_LOW_WATER,
      drainTimeoutMs = 5000,
    } = {},
  ) {
    const entry = this._peers.get(remotePeerId);
    if (!entry || !entry.channel || entry.channel.readyState !== 'open') {
      return { ok: false, reason: 'Peer channel is not open.' };
    }
    if (!isValidAssetHash(hash) || !ALLOWED_ASSET_MIME_SET.has(mimeType)) {
      return { ok: false, reason: 'Invalid asset metadata.' };
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_ASSET_BYTES) {
      return { ok: false, reason: 'Invalid asset byte payload.' };
    }

    const safeChunkSize = Math.max(256, Math.min(ASSET_RAW_CHUNK_BYTES, Math.floor(chunkSize)));
    const totalChunks = Math.ceil(bytes.byteLength / safeChunkSize);

    const metaEnv = createEnvelope(MESSAGE_TYPES.ASSET_META, this.peerId, {
      transferId,
      hash,
      mimeType,
      byteLength: bytes.byteLength,
      totalChunks,
    });
    if (!this.sendToPeer(remotePeerId, metaEnv)) {
      return { ok: false, reason: 'Failed to send asset metadata.' };
    }

    let backpressureWaits = 0;
    for (let index = 0; index < totalChunks; index += 1) {
      if (this._destroyed || entry.channel?.readyState !== 'open') {
        return { ok: false, reason: 'Peer disconnected during asset transfer.', backpressureWaits };
      }

      if (Number(entry.channel.bufferedAmount || 0) > highWater) {
        backpressureWaits += 1;
        const drained = await waitForChannelDrain(entry.channel, {
          lowWater,
          timeoutMs: drainTimeoutMs,
        });
        if (!drained || this._destroyed || entry.channel?.readyState !== 'open') {
          return { ok: false, reason: 'Channel backpressure drain failed.', backpressureWaits };
        }
      }

      const start = index * safeChunkSize;
      const slice = bytes.subarray(start, Math.min(start + safeChunkSize, bytes.byteLength));
      const chunkEnv = createEnvelope(MESSAGE_TYPES.ASSET_CHUNK, this.peerId, {
        transferId,
        hash,
        index,
        totalChunks,
        data: uint8ToBase64(slice),
      });
      if (!this.sendToPeer(remotePeerId, chunkEnv)) {
        return { ok: false, reason: 'Failed to send asset chunk.', backpressureWaits };
      }
    }

    return { ok: true, totalChunks, byteLength: bytes.byteLength, backpressureWaits };
  }

  _setPeerState(entry, nextState) {
    if (entry.state === nextState) {
      return;
    }
    entry.state = nextState;
    this._emitStateChange();
  }

  _armConnectionTimeout(entry) {
    this._clearTimeout(entry);
    if (this.connectionTimeoutMs <= 0) {
      return;
    }
    entry.timeoutTimer = setTimeout(() => {
      entry.timeoutTimer = null;
      if (this._peers.get(entry.remotePeerId) === entry && entry.state !== 'connected') {
        this._handlePeerDrop(entry, 'WebRTC connection timed out (strict NAT/firewall may require TURN).');
      }
    }, this.connectionTimeoutMs);
  }

  _clearTimeout(entry) {
    if (entry.timeoutTimer !== null) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
  }

  _clearReconnectTimer(entry) {
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  _handlePeerDrop(entry, reason) {
    if (entry.manualClose || this._destroyed) {
      return;
    }

    const { remotePeerId } = entry;
    const wasConnected = entry.state === 'connected';
    const nextAttempt = entry.reconnectAttempts + 1;

    this._cleanupEntry(entry, false);
    this._peers.delete(remotePeerId);
    if (this.softPeerWarningThreshold > 0 && this._peers.size < this.softPeerWarningThreshold) {
      this._warnedSoftCap = false;
    }
    this._peerCapHit = this.maxPeers > 0 && this._peers.size >= this.maxPeers;

    if (wasConnected) {
      this._onPeerClose(remotePeerId, reason);
    }

    this._emitStateChange();

    if (nextAttempt <= this.maxReconnectAttempts && !this._isPolite(remotePeerId)) {
      const delayMs = this.reconnectBaseMs * 2 ** (nextAttempt - 1);
      const timer = setTimeout(() => {
        const pending = this._peers.get(remotePeerId);
        if (this._destroyed || !pending || pending.pc || pending.reconnectTimer !== timer) {
          return;
        }
        const retried = this.ensurePeer(remotePeerId, { initiator: true });
        if (retried) {
          retried.reconnectAttempts = nextAttempt;
        }
      }, delayMs);

      this._peers.set(remotePeerId, {
        remotePeerId,
        pc: null,
        channel: null,
        state: 'connecting',
        iceConnectionState: 'new',
        iceGatheringState: 'new',
        transportType: 'unknown',
        manualClose: false,
        listeners: [],
        pendingCandidates: [],
        timeoutTimer: null,
        reconnectTimer: timer,
        iceRestartTimer: null,
        iceRestartAttempts: 0,
        lastIceRestartAt: 0,
        reconnectAttempts: nextAttempt,
      });
    } else if (nextAttempt > this.maxReconnectAttempts) {
      this._onError({ remotePeerId, message: reason });
    }
  }

  _cleanupEntry(entry, emitClose = true) {
    entry.manualClose = true;
    this._clearTimeout(entry);
    this._clearReconnectTimer(entry);
    this._clearIceRestartTimer(entry);

    for (const remove of entry.listeners) {
      try {
        remove();
      } catch {
        // Ignore listener removal errors.
      }
    }
    entry.listeners = [];
    entry.pendingCandidates = [];

    if (entry.channel) {
      try {
        entry.channel.close();
      } catch {
        // Ignore close errors.
      }
      entry.channel = null;
    }

    if (entry.pc) {
      try {
        entry.pc.close();
      } catch {
        // Ignore close errors.
      }
      entry.pc = null;
    }

    if (emitClose && entry.state === 'connected') {
      this._onPeerClose(entry.remotePeerId, 'Peer left room.');
    }
  }

  removePeer(remotePeerId) {
    const entry = this._peers.get(remotePeerId);
    if (!entry) {
      return;
    }
    this._peers.delete(remotePeerId);
    if (this.softPeerWarningThreshold > 0 && this._peers.size < this.softPeerWarningThreshold) {
      this._warnedSoftCap = false;
    }
    this._peerCapHit = this.maxPeers > 0 && this._peers.size >= this.maxPeers;
    this._cleanupEntry(entry, true);
    this._emitStateChange();
  }

  destroy() {
    this._destroyed = true;
    for (const entry of this._peers.values()) {
      this._cleanupEntry(entry, false);
    }
    this._peers.clear();
    this._warnedSoftCap = false;
    this._peerCapHit = false;
    this._reassembler.clear();
    this._dedupe.clear();
  }
}
