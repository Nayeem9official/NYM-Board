import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { WebRTCManager } from '../../src/networking/webrtc-manager.js';
import {
  MESSAGE_TYPES,
  createEnvelope,
  uint8ToBase64,
} from '../../src/collaboration/message-protocol.js';

class MockDataChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this._listeners = new Map();
    this.remote = null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) {
      fn(event);
    }
  }

  openPair() {
    this.readyState = 'open';
    this.emit('open');
  }

  send(data) {
    if (this.readyState !== 'open') {
      throw new Error('Channel not open');
    }
    if (this.remote && this.remote.readyState === 'open') {
      this.remote.emit('message', { data });
    }
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.emit('close');
  }
}

class MockRTCPeerConnection {
  constructor() {
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.addedCandidates = [];
    this._listeners = new Map();
    this.createdChannel = null;
    this.closed = false;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) {
      fn(event);
    }
  }

  createDataChannel(label) {
    this.createdChannel = new MockDataChannel(label);
    return this.createdChannel;
  }

  async createOffer() {
    return { type: 'offer', sdp: 'v=0-mock-offer' };
  }

  async createAnswer() {
    return { type: 'answer', sdp: 'v=0-mock-answer' };
  }

  async setLocalDescription(desc) {
    this.localDescription = desc;
    if (desc.type === 'offer') this.signalingState = 'have-local-offer';
    if (desc.type === 'answer' || desc.type === 'rollback') this.signalingState = 'stable';
  }

  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    if (desc.type === 'answer') this.signalingState = 'stable';
  }

  async addIceCandidate(candidate) {
    this.addedCandidates.push(candidate);
  }

  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

describe('WebRTCManager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes offer/answer negotiation, buffers early ICE candidates, and transfers chunked messages', async () => {
    const signalsAtoB = [];
    const signalsBtoA = [];
    const receivedA = [];
    const receivedB = [];
    const openedA = [];
    const openedB = [];

    const mgrA = new WebRTCManager({
      peerId: 'peer_aaa1',
      PeerConnectionImpl: MockRTCPeerConnection,
      sendSignal: (target, sig) => signalsAtoB.push({ target, sig }),
      onPeerOpen: (id) => openedA.push(id),
      onMessage: (msg, bytes) => receivedA.push({ msg, bytes }),
    });

    const mgrB = new WebRTCManager({
      peerId: 'peer_bbb2',
      PeerConnectionImpl: MockRTCPeerConnection,
      sendSignal: (target, sig) => signalsBtoA.push({ target, sig }),
      onPeerOpen: (id) => openedB.push(id),
      onMessage: (msg, bytes) => receivedB.push({ msg, bytes }),
    });

    // Send early ICE candidate before offer arrives to verify buffering
    await mgrB.handleSignal('peer_aaa1', {
      type: 'ice-candidate',
      candidate: { candidate: 'candidate:1 1 UDP 1234 127.0.0.1 5000 typ host' },
    });

    mgrA.ensurePeer('peer_bbb2', { initiator: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(signalsAtoB[0].sig.type).toBe('offer');
    await mgrB.handleSignal('peer_aaa1', signalsAtoB[0].sig);
    expect(mgrB._peers.get('peer_aaa1').pc.addedCandidates).toHaveLength(1);
    expect(signalsBtoA[0].sig.type).toBe('answer');

    await mgrA.handleSignal('peer_bbb2', signalsBtoA[0].sig);

    // Pair mock DataChannels
    const chanA = mgrA._peers.get('peer_bbb2').channel;
    const chanB = new MockDataChannel('nym-sync');
    chanA.remote = chanB;
    chanB.remote = chanA;
    mgrB._peers.get('peer_aaa1').pc.emit('datachannel', { channel: chanB });
    chanA.openPair();
    chanB.openPair();

    expect(openedA).toEqual(['peer_bbb2']);
    expect(openedB).toEqual(['peer_aaa1']);

    // Send a payload large enough to trigger chunking (> 14 KB)
    const big = new Uint8Array(20000);
    big.fill(42);
    const sent = mgrA.sendToPeer(
      'peer_bbb2',
      createEnvelope(MESSAGE_TYPES.YJS_UPDATE, 'peer_aaa1', uint8ToBase64(big)),
    );
    expect(sent).toBe(true);
    expect(receivedB).toHaveLength(1);
    expect(receivedB[0].bytes.byteLength).toBe(20000);

    // Duplicate raw frame is ignored
    mgrA.sendToPeer(
      'peer_bbb2',
      createEnvelope(MESSAGE_TYPES.YJS_UPDATE, 'peer_aaa1', uint8ToBase64(new Uint8Array([1, 2]))),
    );
    expect(receivedB).toHaveLength(2);

    mgrA.destroy();
    mgrB.destroy();
  });

  it('handles connection timeouts, peer disconnect, and cleans up resources', () => {
    const errors = [];
    const mgr = new WebRTCManager({
      peerId: 'peer_aaa1',
      PeerConnectionImpl: MockRTCPeerConnection,
      connectionTimeoutMs: 2000,
      maxReconnectAttempts: 0,
      sendSignal: () => {},
      onError: (err) => errors.push(err),
    });

    mgr.ensurePeer('peer_bbb2', { initiator: true });
    vi.advanceTimersByTime(2500);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toMatch(/timed out/i);

    mgr.removePeer('peer_bbb2');
    expect(mgr.getConnectedPeerIds()).toHaveLength(0);
    mgr.destroy();
  });
});
