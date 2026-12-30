import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { AwarenessStore } from '../../src/collaboration/awareness.js';

describe('AwarenessStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('generates a safe local profile without secrets', () => {
    const store = new AwarenessStore({ pruneIntervalMs: 0 });
    const profile = store.getLocalProfile();
    expect(profile.peerId.length).toBeGreaterThanOrEqual(4);
    expect(profile.name).toMatch(/^Guest /);
    expect(profile.color).toMatch(/^#[0-9a-f]{6}$/i);
    store.destroy();
  });

  it('throttles rapid cursor updates and sends latest coordinates', () => {
    const sent = [];
    const store = new AwarenessStore({
      cursorThrottleMs: 50,
      pruneIntervalMs: 0,
      onBroadcast: (payload) => sent.push(payload),
    });

    vi.setSystemTime(1000);
    store.setLocalCursor({ x: 10, y: 20 });
    expect(sent).toHaveLength(1);
    expect(sent[0].cursor).toEqual({ x: 10, y: 20 });

    store.setLocalCursor({ x: 15, y: 25 });
    store.setLocalCursor({ x: 30, y: 40 });
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(60);
    expect(sent).toHaveLength(2);
    expect(sent[1].cursor).toEqual({ x: 30, y: 40 });

    store.clearLocalCursor();
    expect(sent).toHaveLength(3);
    expect(sent[2].cursor).toBeNull();
    store.destroy();
  });

  it('ignores self updates, tracks remote peers, and prunes stale entries', () => {
    const store = new AwarenessStore({
      profile: { peerId: 'peer_local1', name: 'Local User', color: '#2563eb' },
      presenceTimeoutMs: 5000,
      pruneIntervalMs: 0,
    });

    expect(store.updateRemote({ peerId: 'peer_local1', name: 'Echo' })).toBe(false);
    expect(
      store.updateRemote(
        { peerId: 'peer_remote1', name: 'Alice', color: '#059669', cursor: { x: 50, y: 60 } },
        { transport: 'webrtc', now: 1000 },
      ),
    ).toBe(true);

    expect(store.getParticipants()).toHaveLength(2);
    expect(store.getRemotePeers()[0].transport).toBe('webrtc');

    expect(store.pruneStale(4000)).toBe(false);
    expect(store.pruneStale(7000)).toBe(true);
    expect(store.getRemotePeers()).toHaveLength(0);
    store.destroy();
  });
});
