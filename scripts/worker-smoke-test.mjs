import WebSocket from 'ws';

export const DEFAULT_ALLOWED_ORIGINS = 'https://nym-board.pages.dev,https://nayeem9official.github.io';
export const PEER_ID = 'peer_smoke_1';
export const ROOM_ID = 'qa-smoke-01';

// Strict per-request timeout (10 seconds) and retry configuration
export const REQUEST_TIMEOUT_MS = 10000;
export const DEFAULT_RETRY_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 2000;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parsePositiveInt(rawValue, fallback) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(rawValue), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exit(1);
}

export async function checkHttpStatus(
  label,
  url,
  expectedStatus,
  headers = {},
  expectJson = null,
  {
    retryAttempts = DEFAULT_RETRY_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    retryOnStatuses = [502, 503, 504],
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {},
) {
  const maxAttempts = Math.max(1, retryAttempts);
  const retryable = new Set(retryOnStatuses);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    let body = '';
    let contentType = '';

    try {
      const signal = typeof AbortSignal?.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      response = await fetch(url, { headers, signal });
      contentType = response.headers.get('content-type') || '';
      body = await response.text();
    } catch (err) {
      if (attempt < maxAttempts) {
        console.log(
          `WAIT  ${label} -> network/transient error (${err?.message || err}) (attempt ${attempt}/${maxAttempts}), retrying in ${retryDelayMs}ms...`,
        );
        await sleep(retryDelayMs);
        continue;
      }
      fail(`${label} network error after ${maxAttempts} attempt(s): ${err?.message || err}`);
    }

    if (response.status !== expectedStatus) {
      if (attempt < maxAttempts && (retryable.has(response.status) || response.status >= 500)) {
        console.log(
          `WAIT  ${label} -> HTTP ${response.status} (expected ${expectedStatus}, Content-Type: ${contentType || '(missing)'}) (attempt ${attempt}/${maxAttempts}), retrying in ${retryDelayMs}ms...`,
        );
        await sleep(retryDelayMs);
        continue;
      }
      console.log(`FAIL  ${label} -> HTTP ${response.status} (expected ${expectedStatus})`);
      console.error(`Content-Type: ${contentType || '(missing)'}`);
      console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
      fail(`${label} returned HTTP ${response.status}, expected ${expectedStatus}`);
    }

    console.log(`PASS  ${label} -> HTTP ${response.status} (expected ${expectedStatus})`);

    if (expectJson) {
      if (!contentType.toLowerCase().includes('application/json')) {
        console.error(`Content-Type: ${contentType || '(missing)'}`);
        console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
        fail(`${label} returned unexpected Content-Type: ${contentType || '(missing)'}`);
      }

      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        console.error(`Content-Type: ${contentType || '(missing)'}`);
        console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
        fail(`${label} did not return valid JSON.`);
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.error(`Content-Type: ${contentType || '(missing)'}`);
        console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
        fail(`${label} did not return a JSON object.`);
      }

      for (const [key, value] of Object.entries(expectJson)) {
        if (parsed[key] !== value) {
          console.error(`Content-Type: ${contentType || '(missing)'}`);
          console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
          fail(`${label} expected JSON ${key}=${JSON.stringify(value)}, got ${JSON.stringify(parsed[key])}`);
        }
      }

      console.log(`PASS  ${label} Content-Type & JSON -> ${contentType} | ${JSON.stringify(parsed)}`);
      return parsed;
    }
    return null;
  }

  return null;
}

export function runSingleWsAttempt(
  label,
  wsUrl,
  origin,
  expectedStatus,
  timeoutMs = REQUEST_TIMEOUT_MS,
  WebSocketImpl = WebSocket,
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {}
        try {
          ws.terminate();
        } catch {}
      }
    };

    const finish = (err, result = null) => {
      if (settled) return;
      settled = true;
      try {
        if (err) reject(err);
        else resolve(result);
      } finally {
        cleanup();
      }
    };

    try {
      ws = new WebSocketImpl(wsUrl, {
        headers: origin ? { Origin: origin } : {},
        handshakeTimeout: timeoutMs,
      });

      timer = setTimeout(() => {
        finish(new Error(`${label} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      ws.on('unexpected-response', (_req, res) => {
        const statusCode = res.statusCode;
        try {
          res.resume();
        } catch {}
        if (statusCode === expectedStatus) {
          console.log(`PASS  ${label} -> HTTP ${statusCode} (expected ${expectedStatus})`);
          finish(null, statusCode);
        } else {
          console.log(`FAIL  ${label} -> HTTP ${statusCode} (expected ${expectedStatus})`);
          finish(new Error(`${label} expected HTTP ${expectedStatus}, got ${statusCode}`));
        }
      });

      ws.on('open', () => {
        finish(new Error(`${label} unexpectedly opened a WebSocket without failing HTTP ${expectedStatus}.`));
      });

      ws.on('error', (err) => {
        finish(err);
      });
    } catch (err) {
      finish(err);
    }
  });
}

export async function checkWsStatus(
  label,
  wsUrl,
  origin,
  expectedStatus,
  {
    retryAttempts = DEFAULT_RETRY_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    timeoutMs = REQUEST_TIMEOUT_MS,
    WebSocketImpl = WebSocket,
  } = {},
) {
  const maxAttempts = Math.max(1, retryAttempts);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await runSingleWsAttempt(label, wsUrl, origin, expectedStatus, timeoutMs, WebSocketImpl);
    } catch (err) {
      if (attempt < maxAttempts) {
        console.log(
          `WAIT  ${label} -> transient error (${err?.message || err}) (attempt ${attempt}/${maxAttempts}), retrying in ${retryDelayMs}ms...`,
        );
        await sleep(retryDelayMs);
        continue;
      }
      fail(`${label} failed after ${maxAttempts} attempt(s): ${err?.message || err}`);
    }
  }
  return null;
}

export async function main() {
  const rawUrl = (process.env.TARGET_URL || process.argv[2] || '').trim().replace(/\/+$/, '');
  const rawOrigins = process.env.ALLOWED_ORIGINS || process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGINS;
  const allowedOrigins = rawOrigins
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (!rawUrl) {
    fail('Missing TARGET_URL (pass deployed Worker HTTPS URL).');
  }
  if (allowedOrigins.length === 0) {
    fail('ALLOWED_ORIGINS is empty.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(`Invalid TARGET_URL: ${rawUrl}`);
  }

  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    fail('TARGET_URL must start with https://');
  }

  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${parsed.host}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`;

  // Allow Cloudflare edge/Durable Object propagation right after deploy before failing hard
  const retryAttempts = parsePositiveInt(process.env.SMOKE_RETRY_ATTEMPTS, 12);
  const retryDelayMs = parsePositiveInt(process.env.SMOKE_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS);
  const readinessRetry = {
    retryAttempts,
    retryDelayMs,
    retryOnStatuses: [404, 426, 502, 503, 504],
    timeoutMs: REQUEST_TIMEOUT_MS,
  };

  await checkHttpStatus(
    'GET /health',
    `${rawUrl}/health`,
    200,
    {},
    {
      ok: true,
      service: 'nym-board-signaling',
    },
    readinessRetry,
  );
  const pubkey = await checkHttpStatus(
    'GET /api/auth/pubkey',
    `${rawUrl}/api/auth/pubkey?room=${ROOM_ID}`,
    200,
    {},
    {
      ok: true,
    },
    readinessRetry,
  );
  if (typeof pubkey?.serverPublicKey !== 'string' || pubkey.serverPublicKey.length < 20) {
    fail('GET /api/auth/pubkey returned an empty or invalid serverPublicKey.');
  }

  await checkHttpStatus('GET /unknown', `${rawUrl}/unknown`, 404);
  await checkHttpStatus('Disallowed Origin (HTTP)', `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 403, {
    Origin: 'https://evil.example',
  });
  await checkHttpStatus('Missing Origin (HTTP)', `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 403);
  await checkWsStatus('WS rejected for disallowed Origin', wsUrl, 'https://evil.example', 403);

  for (const origin of allowedOrigins) {
    await checkHttpStatus(
      `Subpath Origin rejected (${origin}/NYM-Board/)`,
      `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`,
      403,
      { Origin: `${origin}/NYM-Board/` },
    );
    await checkHttpStatus(`Invalid room ID (${origin})`, `${rawUrl}/ws?room=ab&peerId=${PEER_ID}`, 400, {
      Origin: origin,
    });
    await checkHttpStatus(`Non-WS upgrade check (${origin})`, `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 426, {
      Origin: origin,
    });
    await checkWsStatus(`Unauthenticated WS rejected (${origin})`, wsUrl, origin, 401);
  }

  console.log('ALL_SMOKE_TESTS_PASSED');
  process.exit(0);
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('worker-smoke-test.mjs') ||
    process.argv[1].endsWith('worker-smoke-test'));

if (isDirectRun) {
  main().catch((err) => {
    fail(err?.message || String(err));
  });
}

