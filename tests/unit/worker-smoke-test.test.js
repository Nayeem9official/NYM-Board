import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  checkHttpStatus,
  checkWsStatus,
  runSingleWsAttempt,
  parsePositiveInt,
  REQUEST_TIMEOUT_MS,
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
} from '../../scripts/worker-smoke-test.mjs';

class MockWebSocketClient extends EventEmitter {
  constructor(url, options = {}) {
    super();
    this.url = url;
    this.options = options;
    this.closed = false;
    this.terminated = false;
  }

  close() {
    this.closed = true;
  }

  terminate() {
    this.terminated = true;
  }
}

describe('scripts/worker-smoke-test.mjs', () => {
  it('defines strict 10s per-request timeout and 3 retries with 2-second backoff', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(10000);
    expect(DEFAULT_RETRY_ATTEMPTS).toBe(3);
    expect(DEFAULT_RETRY_DELAY_MS).toBe(2000);
  });

  it('parses positive integers and safely handles invalid values', () => {
    expect(parsePositiveInt('5', 1)).toBe(5);
    expect(parsePositiveInt('0', 1)).toBe(1);
    expect(parsePositiveInt('-4', 1)).toBe(1);
    expect(parsePositiveInt('abc', 2)).toBe(2);
    expect(parsePositiveInt(undefined, 3)).toBe(3);
    expect(parsePositiveInt(null, 3)).toBe(3);
    expect(parsePositiveInt('', 4)).toBe(4);
  });

  describe('checkHttpStatus', () => {
    it('passes AbortSignal timeout to fetch and returns parsed JSON on 200 OK', async () => {
      const originalFetch = globalThis.fetch;
      let interceptedSignal = null;

      try {
        globalThis.fetch = vi.fn(async (url, init) => {
          interceptedSignal = init?.signal;
          return {
            status: 200,
            headers: new Map([['content-type', 'application/json']]),
            text: async () => JSON.stringify({ ok: true, service: 'nym-board-signaling' }),
          };
        });

        const result = await checkHttpStatus(
          'Test Health',
          'https://example.com/health',
          200,
          {},
          { ok: true },
          { retryAttempts: 1, timeoutMs: 5000 },
        );

        expect(result).toEqual({ ok: true, service: 'nym-board-signaling' });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(interceptedSignal).toBeDefined();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('retries up to 3 times on transient network error / ECONNRESET and succeeds on subsequent attempt', async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;

      try {
        globalThis.fetch = vi.fn(async () => {
          attempts += 1;
          if (attempts < 3) {
            const err = new Error('read ECONNRESET');
            err.code = 'ECONNRESET';
            throw err;
          }
          return {
            status: 200,
            headers: new Map([['content-type', 'text/plain']]),
            text: async () => 'OK',
          };
        });

        const result = await checkHttpStatus(
          'Test Retry',
          'https://example.com/retry',
          200,
          {},
          null,
          { retryAttempts: 3, retryDelayMs: 10 },
        );

        expect(result).toBeNull();
        expect(attempts).toBe(3);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('retries on status >= 500 (e.g. 502 Bad Gateway) and succeeds when server recovers', async () => {
      const originalFetch = globalThis.fetch;
      let attempts = 0;

      try {
        globalThis.fetch = vi.fn(async () => {
          attempts += 1;
          if (attempts === 1) {
            return {
              status: 502,
              headers: new Map([['content-type', 'text/plain']]),
              text: async () => 'Bad Gateway',
            };
          }
          return {
            status: 404,
            headers: new Map([['content-type', 'text/plain']]),
            text: async () => 'Not Found',
          };
        });

        await checkHttpStatus(
          'Test 502 Retry',
          'https://example.com/unknown',
          404,
          {},
          null,
          { retryAttempts: 2, retryDelayMs: 10 },
        );

        expect(attempts).toBe(2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('WebSocket check & cleanup resilience', () => {
    it('guarantees ws.close() and ws.terminate() are called in finally block on unexpected-response (401/403)', async () => {
      let createdWs = null;

      class TestWs extends MockWebSocketClient {
        constructor(...args) {
          super(...args);
          createdWs = this;
          setTimeout(() => {
            this.emit('unexpected-response', {}, {
              statusCode: 403,
              resume: vi.fn(),
            });
          }, 5);
        }
      }

      const status = await runSingleWsAttempt(
        'WS 403 Test',
        'wss://example.com/ws',
        'https://evil.example',
        403,
        1000,
        TestWs,
      );

      expect(status).toBe(403);
      expect(createdWs).not.toBeNull();
      expect(createdWs.closed).toBe(true);
      expect(createdWs.terminated).toBe(true);
    });

    it('guarantees ws.close() and ws.terminate() are called in finally block on error / ECONNRESET', async () => {
      let createdWs = null;

      class TestWs extends MockWebSocketClient {
        constructor(...args) {
          super(...args);
          createdWs = this;
          setTimeout(() => {
            const err = new Error('read ECONNRESET');
            err.code = 'ECONNRESET';
            this.emit('error', err);
          }, 5);
        }
      }

      await expect(
        runSingleWsAttempt('WS Error Test', 'wss://example.com/ws', 'https://evil.example', 403, 1000, TestWs),
      ).rejects.toThrow('read ECONNRESET');

      expect(createdWs).not.toBeNull();
      expect(createdWs.closed).toBe(true);
      expect(createdWs.terminated).toBe(true);
    });

    it('guarantees ws.close() and ws.terminate() are called in finally block on timeout', async () => {
      let createdWs = null;

      class TestWs extends MockWebSocketClient {
        constructor(...args) {
          super(...args);
          createdWs = this;
          // Never emit any event to trigger timeout
        }
      }

      await expect(
        runSingleWsAttempt('WS Timeout Test', 'wss://example.com/ws', 'https://evil.example', 403, 30, TestWs),
      ).rejects.toThrow('timed out after 30ms');

      expect(createdWs).not.toBeNull();
      expect(createdWs.closed).toBe(true);
      expect(createdWs.terminated).toBe(true);
    });

    it('checkWsStatus retries up to 3 times on transient network resets before succeeding', async () => {
      let attempts = 0;

      class FlakyWs extends MockWebSocketClient {
        constructor(...args) {
          super(...args);
          attempts += 1;
          const current = attempts;
          setTimeout(() => {
            if (current < 2) {
              const err = new Error('read ECONNRESET');
              err.code = 'ECONNRESET';
              this.emit('error', err);
            } else {
              this.emit('unexpected-response', {}, {
                statusCode: 401,
                resume: vi.fn(),
              });
            }
          }, 5);
        }
      }

      const result = await checkWsStatus(
        'WS Flaky Test',
        'wss://example.com/ws',
        'https://nym-board.pages.dev',
        401,
        { retryAttempts: 3, retryDelayMs: 10, timeoutMs: 1000, WebSocketImpl: FlakyWs },
      );

      expect(result).toBe(401);
      expect(attempts).toBe(2);
    });
  });
});
