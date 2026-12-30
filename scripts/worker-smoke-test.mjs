import WebSocket from 'ws';

const DEFAULT_ALLOWED_ORIGIN = 'https://nayeem9official.github.io';
const PEER_ID = 'peer_smoke_1';
const ROOM_ID = 'qa-smoke-01';
const TIMEOUT_MS = 10000;

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exit(1);
}

async function checkHttpStatus(label, url, expectedStatus, headers = {}, expectJson = null) {
  const response = await fetch(url, { headers });
  const contentType = response.headers.get('content-type') || '';
  const body = await response.text();
  console.log(`${response.status === expectedStatus ? 'PASS' : 'FAIL'}  ${label} -> HTTP ${response.status} (expected ${expectedStatus})`);

  if (response.status !== expectedStatus) {
    console.error(`Content-Type: ${contentType || '(missing)'}`);
    console.error(`Body (first 500 chars): ${body.slice(0, 500)}`);
    fail(`${label} returned HTTP ${response.status}, expected ${expectedStatus}`);
  }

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
  }
}

function checkWsRejected(wsUrl, badOrigin) {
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
      headers: { Origin: badOrigin },
      handshakeTimeout: TIMEOUT_MS,
    });

    const timer = setTimeout(() => {
      ws.terminate();
      finish(new Error('Disallowed WebSocket upgrade timed out.'));
    }, TIMEOUT_MS);

    ws.on('unexpected-response', (_req, res) => {
      console.log(`${res.statusCode === 403 ? 'PASS' : 'FAIL'}  WS rejected for disallowed Origin -> HTTP ${res.statusCode} (expected 403)`);
      res.resume();
      if (res.statusCode === 403) {
        finish();
      } else {
        finish(new Error(`Expected HTTP 403 for disallowed Origin, got ${res.statusCode}`));
      }
    });

    ws.on('open', () => {
      ws.close();
      finish(new Error('WebSocket upgrade unexpectedly succeeded for disallowed Origin.'));
    });

    ws.on('error', (err) => {
      finish(new Error(`Unexpected WebSocket error during disallowed Origin test: ${err.message}`));
    });
  });
}

function checkWsWelcome(wsUrl, allowedOrigin) {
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
      headers: { Origin: allowedOrigin },
      handshakeTimeout: TIMEOUT_MS,
    });

    const timer = setTimeout(() => {
      ws.terminate();
      finish(new Error('WebSocket welcome handshake timed out.'));
    }, TIMEOUT_MS);

    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      finish(new Error(`WebSocket upgrade failed with HTTP ${res.statusCode}.`));
    });

    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        ws.close();
        finish(new Error('WebSocket welcome payload was not valid JSON.'));
        return;
      }

      if (data.type !== 'welcome' || data.peerId !== PEER_ID || !Array.isArray(data.peers)) {
        ws.close();
        finish(new Error(`Unexpected welcome payload: ${JSON.stringify(data)}`));
        return;
      }

      console.log(`PASS  WS welcome handshake -> ${JSON.stringify(data)}`);
      ws.close(1000, 'Smoke test complete');
      finish();
    });

    ws.on('close', (code) => {
      if (!settled) {
        finish(new Error(`WebSocket closed before receiving welcome message (code ${code}).`));
      }
    });

    ws.on('error', (err) => {
      finish(new Error(`WebSocket error: ${err.message}`));
    });
  });
}

async function main() {
  const rawUrl = (process.env.TARGET_URL || process.argv[2] || '').trim().replace(/\/+$/, '');
  const allowedOrigin = (process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN).trim();

  if (!rawUrl) {
    fail('Missing TARGET_URL (pass deployed Worker HTTPS URL).');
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

  await checkHttpStatus('GET /health', `${rawUrl}/health`, 200, {}, {
    ok: true,
    service: 'nym-board-signaling',
  });
  await checkHttpStatus('GET /unknown', `${rawUrl}/unknown`, 404);
  await checkHttpStatus('Disallowed Origin (HTTP)', `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 403, {
    Origin: 'https://evil.example',
  });
  await checkHttpStatus('Missing Origin (HTTP)', `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 403);
  await checkHttpStatus(
    'Subpath Origin rejected (HTTP)',
    `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`,
    403,
    { Origin: `${allowedOrigin}/NYM-Board/` },
  );
  await checkHttpStatus('Invalid room ID (HTTP)', `${rawUrl}/ws?room=ab&peerId=${PEER_ID}`, 400, {
    Origin: allowedOrigin,
  });
  await checkHttpStatus('Non-WS upgrade check (HTTP)', `${rawUrl}/ws?room=${ROOM_ID}&peerId=${PEER_ID}`, 426, {
    Origin: allowedOrigin,
  });

  await checkWsRejected(wsUrl, 'https://evil.example');
  await checkWsWelcome(wsUrl, allowedOrigin);

  console.log('ALL_SMOKE_TESTS_PASSED');
}

main().catch((err) => {
  fail(err?.message || String(err));
});
