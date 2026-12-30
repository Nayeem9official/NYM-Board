import { describe, expect, it, beforeEach } from 'vitest';
import { BroadcastTransport } from '../../src/networking/broadcast-transport.js';
import { MESSAGE_TYPES, createEnvelope } from '../../src/collaboration/message-protocol.js';

function createMockBroadcastBus() {
  const channels = new Map();

  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this._listeners = new Set();
      if (!channels.has(name)) {
        channels.set(name, new Set());
      }
      channels.get(name).add(this);
    }

    addEventListener(type, fn) {
      if (type === 'message') {
        this._listeners.add(fn);
      }
    }

    removeEventListener(type, fn) {
      if (type === 'message') {
        this._listeners.delete(fn);
      }
    }

    postMessage(data) {
      const group = channels.get(this.name);
      if (!group) return;
      for (const target of group) {
        if (target === this) continue;
        for (const listener of target._listeners) {
          listener({ data: structuredClone(data) });
        }
      }
    }

    close() {
      const group = channels.get(this.name);
      if (group) {
        group.delete(this);
      }
      this._listeners.clear();
    }
  }

  return MockBroadcastChannel;
}

describe('BroadcastTransport', () => {
  let MockBC;

  beforeEach(() => {
    MockBC = createMockBroadcastBus();
  });

  it('delivers messages across same-room tabs, prevents echo loops, and cleans up on leave', () => {
    const receivedA = [];
    const receivedB = [];
    const leftA = [];

    const a = new BroadcastTransport({
      roomId: 'room-1234',
      peerId: 'peer_tab_a',
      BroadcastChannelImpl: MockBC,
      onMessage: (msg) => receivedA.push(msg),
      onPeerLeave: (id) => leftA.push(id),
    });

    const b = new BroadcastTransport({
      roomId: 'room-1234',
      peerId: 'peer_tab_b',
      BroadcastChannelImpl: MockBC,
      onMessage: (msg) => receivedB.push(msg),
    });

    expect(a.open()).toBe(true);
    expect(b.open()).toBe(true);

    const envelope = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_tab_a', {
      peerId: 'peer_tab_a',
      name: 'Tab A',
      color: '#2563eb',
      cursor: { x: 1, y: 2 },
    });

    a.send(envelope);
    expect(receivedA).toHaveLength(0);
    expect(receivedB).toHaveLength(1);
    expect(receivedB[0].msgId).toBe(envelope.msgId);

    // Duplicate message should be dropped
    a.send(envelope);
    expect(receivedB).toHaveLength(1);

    b.close();
    expect(leftA).toEqual(['peer_tab_b']);
    a.close();
  });

  it('isolates different rooms and degrades gracefully when BroadcastChannel is unavailable', () => {
    const receivedOther = [];
    const a = new BroadcastTransport({
      roomId: 'room-alpha',
      peerId: 'peer_a111',
      BroadcastChannelImpl: MockBC,
    });
    const other = new BroadcastTransport({
      roomId: 'room-bravo',
      peerId: 'peer_b222',
      BroadcastChannelImpl: MockBC,
      onMessage: (msg) => receivedOther.push(msg),
    });
    a.open();
    other.open();

    a.send(
      createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_a111', {
        peerId: 'peer_a111',
        name: 'A',
        color: '#2563eb',
        cursor: null,
      }),
    );
    expect(receivedOther).toHaveLength(0);
    a.close();
    other.close();

    const unsupported = new BroadcastTransport({
      roomId: 'room-alpha',
      peerId: 'peer_c333',
      BroadcastChannelImpl: null,
    });
    expect(unsupported.isSupported()).toBe(false);
    expect(unsupported.open()).toBe(false);
  });
});
