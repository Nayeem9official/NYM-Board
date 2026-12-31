import WebSocket from 'ws';

const DEFAULT_ALLOWED_ORIGINS = 'https://nym-board.pages.dev,https://nayeem9official.github.io';
const PEER_ID = 'peer_smoke_1';
const ROOM_ID = 'qa-smoke-01';
const TIMEOUT_MS = 10000;

const DEFAULT_RETRY_ATTEMPTS = 1;
const DEFAULT_RETRY_DELAY_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInt(rawValue, fallback) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(rawValue), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exit(1);
}

async function checkHttpStatus(
  label,
  url,
  expectedStatus,
  headers = {},
  expectJson = null,
  { retryAttempts = 1, retryDelayMs = DEFAULT_RETRY_DELAY_MS, retryOnStatuses = [] } = {},
) {
  const maxAttempts = Math.max(1, retryAttempts);
  const retryable = new Set(retryOnStatuses);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    let body = '';
    let contentType = '';

    try {
      response = await fetch(url, { headers });
      contentType = response.headers.get('content-type') || '';
      body = await response.text();
    } catch (err) {
      if (attempt < maxAttempts) {
        console.log(`WAIT  ${label} -> network error (${err?.message || err}) (attempt ${attempt}/${maxAttempts}), retrying in ${retryDelayMs}ms...`);
        await sleep(retryDelayMs);
        continue;
      }
      fail(`${label} network error after ${maxAttempts} attempt(s): ${err?.message || err}`);
    }

    if (response.status !== expectedStatus) {
      if (attempt < maxAttempts && retryable.has(response.status)) {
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

function checkWsStatus(label, wsUrl, origin, expectedStatus) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const ws = new WebSocket(wsUrl, {
      headers: origin ? { Origin: origin } : {},
      handshakeTimeout: TIMEOUT_MS,
    });

    const timer = setTimeout(() => {
      ws.terminate();
      finish(new Error(`${label} timed out.`));
    }, TIMEOUT_MS);

    ws.on('unexpected-response', (_req, res) => {
      console.log(`${res.statusCode === expectedStatus ? 'PASS' : 'FAIL'}  ${label} -> HTTP ${res.statusCode} (expected ${expectedStatus})`);
      res.resume();
      if (res.statusCode === expectedStatus) {
        finish();
      } else {
        finish(new Error(`${label} expected HTTP ${expectedStatus}, got ${res.statusCode}`));
      }
    });

    ws.on('open', () => {
      ws.close();
      finish(new Error(`${label} unexpectedly opened a WebSocket without failing HTTP ${expectedStatus}.`));
    });

    ws.on('error', (err) => {
      finish(new Error(`Unexpected WebSocket error during ${label}: ${err.message}`));
    });
  });
}

async function main() {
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

  const retryAttempts = parsePositiveInt(process.env.SMOKE_RETRY_ATTEMPTS, DEFAULT_RETRY_ATTEMPTS);
  const retryDelayMs = parsePositiveInt(process.env.SMOKE_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS);
  const readinessRetry = {
    retryAttempts,
    retryDelayMs,
    retryOnStatuses: [404, 426, 502, 503, 504],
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
}

main().catch((err) => {
  fail(err?.message || String(err));
});
