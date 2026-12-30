import {
  MESSAGE_TYPES,
  ChunkReassembler,
  MessageDeduplicator,
  encodeForDataChannel,
  validateProtocolMessage,
} from '../collaboration/message-protocol.js';

export const DATA_CHANNEL_LABEL = 'nym-sync';
export const DEFAULT_PEER_TIMEOUT_MS = 12000;
export const DEFAULT_PEER_RECONNECT_MAX = 3;
export const DEFAULT_PEER_RECONNECT_BASE_MS = 1500;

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
    reconnectBaseMs = DEFAULT_PEER_RECONNECT_BASE_MS,
    onMessage = () => {},
    onPeerOpen = () => {},
    onPeerClose = () => {},
    onStateChange = () => {},
    onError = () => {},
  }) {
    this.peerId = peerId;
    this.iceServers = iceServers;
    this._sendSignal = sendSignal;
    this._RTCPeerConnection = PeerConnectionImpl;
    this.connectionTimeoutMs = connectionTimeoutMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.reconnectBaseMs = reconnectBaseMs;
    this._onMessage = onMessage;
    this._onPeerOpen = onPeerOpen;
    this._onPeerClose = onPeerClose;
    this._onStateChange = onStateChange;
    this._onError = onError;

    this._peers = new Map();
    this._reassembler = new ChunkReassembler();
    this._dedupe = new MessageDeduplicator(2048);
    this._destroyed = false;
  }

  isSupported() {
    return typeof this._RTCPeerConnection === 'function';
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

  _isPolite(remotePeerId) {
    return this.peerId > remotePeerId;
  }

  _emitStateChange() {
    this._onStateChange({
      connectedCount: this.getConnectedPeerIds().length,
      totalPeers: this._peers.size,
      peers: this.getPeerStates(),
    });
  }

  ensurePeer(remotePeerId, { initiator = false } = {}) {
    if (this._destroyed || !this.isSupported() || !remotePeerId || remotePeerId === this.peerId) {
      return null;
    }

    const existing = this._peers.get(remotePeerId);
    if (existing) {
      return existing;
    }

    const pc = new this._RTCPeerConnection({ iceServers: this.iceServers });
    const entry = {
      remotePeerId,
      pc,
      channel: null,
      state: 'connecting',
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      timeoutTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      manualClose: false,
      listeners: [],
    };

    this._peers.set(remotePeerId, entry);
    this._attachPeerConnectionListeners(entry);
    this._armConnectionTimeout(entry);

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

    this._bindListener(entry, pc, 'datachannel', (event) => {
      if (event.channel && event.channel.label === DATA_CHANNEL_LABEL) {
        this._attachDataChannel(entry, event.channel);
      }
    });

    this._bindListener(entry, pc, 'connectionstatechange', () => {
      const connState = pc.connectionState;
      if (connState === 'connected') {
        this._clearTimeout(entry);
        entry.reconnectAttempts = 0;
        if (entry.channel && entry.channel.readyState === 'open') {
          this._setPeerState(entry, 'connected');
        }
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
      entry.reconnectAttempts = 0;
      this._setPeerState(entry, 'connected');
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

  async _initiateOffer(entry) {
    const { pc, remotePeerId } = entry;
    try {
      entry.makingOffer = true;
      const offer = await pc.createOffer();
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

    if (wasConnected) {
      this._onPeerClose(remotePeerId, reason);
    }

    this._emitStateChange();

    if (nextAttempt <= this.maxReconnectAttempts && !this._isPolite(remotePeerId)) {
      const delayMs = this.reconnectBaseMs * 2 ** (nextAttempt - 1);
      const timer = setTimeout(() => {
        if (this._destroyed || this._peers.has(remotePeerId)) {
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
        manualClose: false,
        listeners: [],
        pendingCandidates: [],
        timeoutTimer: null,
        reconnectTimer: timer,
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
    this._cleanupEntry(entry, true);
    this._emitStateChange();
  }

  destroy() {
    this._destroyed = true;
    for (const entry of this._peers.values()) {
      this._cleanupEntry(entry, false);
    }
    this._peers.clear();
    this._reassembler.clear();
    this._dedupe.clear();
  }
}
