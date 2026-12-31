import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNALING_URL,
  buildIceServers,
  buildSignalingWebSocketUrl,
  getSignalingConfig,
  getSignalingUrlUpdateMessage,
  validateSignalingUrl,
} from '../../src/networking/signaling-config.js';

describe('networking/signaling-config', () => {
  it('validates signaling URLs and trims trailing slashes', () => {
    expect(validateSignalingUrl('')).toEqual({ valid: true, url: '' });
    expect(validateSignalingUrl('wss://signal.example.com/')).toEqual({
      valid: true,
      url: 'wss://signal.example.com',
    });
    expect(validateSignalingUrl('https://signal.example.com').valid).toBe(false);
    expect(validateSignalingUrl('wss://signal.example.com?bad=1').valid).toBe(false);
  });

  it('normalizes /ws path when building WebSocket URLs', () => {
    expect(buildSignalingWebSocketUrl('wss://signal.example.com', 'room-1234', 'peer_abcd')).toBe(
      'wss://signal.example.com/ws?room=room-1234&peerId=peer_abcd',
    );
    expect(buildSignalingWebSocketUrl('wss://signal.example.com/ws', 'room-1234', 'peer_abcd')).toBe(
      'wss://signal.example.com/ws?room=room-1234&peerId=peer_abcd',
    );
  });

  it('defaults to live production Cloudflare Worker URL when no overrides are given', () => {
    const defaultConfig = getSignalingConfig();
    expect(defaultConfig.signalingUrl).toBe(DEFAULT_SIGNALING_URL);
    expect(defaultConfig.signalingUrl).toBe('wss://nym-board-signaling.nym-tech.workers.dev');
    expect(defaultConfig.isWorkerConfigured).toBe(true);
  });

  it('falls back to build-time VITE_SIGNALING_URL when runtime override is cleared', () => {
    const withEnv = getSignalingConfig({
      signalingUrl: '',
      env: { VITE_SIGNALING_URL: 'wss://default.example.com' },
    });
    expect(withEnv.signalingUrl).toBe('wss://default.example.com');
    expect(withEnv.envSignalingUrl).toBe('wss://default.example.com');
    expect(withEnv.isWorkerConfigured).toBe(true);
    expect(getSignalingUrlUpdateMessage('', withEnv)).toBe(
      'Custom signaling URL cleared — using default signaling server',
    );

    const withoutEnv = getSignalingConfig({
      signalingUrl: '',
      env: {},
    });
    expect(withoutEnv.signalingUrl).toBe('');
    expect(withoutEnv.envSignalingUrl).toBe('');
    expect(withoutEnv.isWorkerConfigured).toBe(false);
    expect(getSignalingUrlUpdateMessage('', withoutEnv)).toBe(
      'Cleared signaling URL — cross-tab mode active',
    );

    expect(getSignalingUrlUpdateMessage('wss://custom.example.com', withEnv)).toBe(
      'Signaling URL updated',
    );
  });

  it('adds TURN URLs without credentials from env and preserves runtime ephemeral credentials', () => {
    const servers = buildIceServers(
      {
        VITE_STUN_URLS: 'stun:stun.example.com:3478',
        VITE_TURN_URLS: 'turn:turn.example.com:3478',
      },
      [
        {
          urls: 'turns:relay.example.com:5349',
          username: 'ephemeral-user',
          credential: 'ephemeral-token',
        },
        {
          urls: 'javascript:alert(1)',
        },
      ],
    );

    expect(servers).toEqual([
      { urls: 'stun:stun.example.com:3478' },
      { urls: 'turn:turn.example.com:3478' },
      {
        urls: 'turns:relay.example.com:5349',
        username: 'ephemeral-user',
        credential: 'ephemeral-token',
      },
    ]);
  });
});
