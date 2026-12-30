# NYM Board — Ephemeral TURN Credential Architecture & Implementation Plan

> **Current Status (v1.0.0):** **NOT IMPLEMENTED.**  
> Today, `src/networking/signaling-config.js` reads `VITE_TURN_URLS` and adds `{ urls }` entries **without** `username` or `credential`. There is **no** backend `/turn-credentials` route in `worker/signaling.js` and **no** frontend runtime fetch for authenticated TURN credentials.  
> **Approval Gate:** Do **not** activate any paid TURN provider or commit TURN credentials without explicit owner approval.

---

## 1. Why This Is Needed
- Default STUN (`stun.l.google.com:19302`) handles direct LAN and simple NAT traversal only.
- Symmetric NATs, mobile carrier CGNAT, and strict corporate/campus firewalls frequently block direct P2P WebRTC DataChannels.
- Static TURN usernames/passwords embedded in `VITE_*` or frontend JS are **publicly extractable** from `dist/assets/*.js` and vulnerable to bandwidth abuse.
- Production deployments therefore require **short-lived, ephemeral TURN credentials** minted server-side.

---

## 2. Target Architecture

```text
Browser (NYM Board)
   │
   │  1. POST/GET https://<worker-host>/turn-credentials?room=<id>
   │     (Origin verified against ALLOWED_ORIGINS, per-IP/room rate limited)
   ▼
Cloudflare Worker (`worker/signaling.js`)
   │
   │  2. Reads TURN secrets from Worker secret bindings ONLY
   │     (never from wrangler.toml [vars], never sent to browser)
   │
   ├── Option A: Cloudflare Calls / Realtime TURN API
   │      (POST generate-ice-servers with short TTL, e.g. 3600s)
   └── Option B: Self-hosted `coturn` HMAC-SHA1 ephemeral token
          (username = "<expiry>:<random>", credential = HMAC-SHA1)
   │
   │  3. Returns HTTP 200 JSON (Cache-Control: no-store)
   │     { "iceServers": [{ "urls": [...], "username": "...", "credential": "..." }], "ttl": 3600 }
   ▼
Browser (`CollabSession` / `getSignalingConfig({ iceServers })`)
   │
   │  4. Passes ephemeral iceServers into `WebRTCManager`
   │  5. Refreshes before expiry only on reconnect / new peer session
   ▼
WebRTC Peer Connection (STUN + authenticated TURN relay fallback)
```

---

## 3. Provider Options (No Provider Activated Yet)

| Option | Pros | Trade-Offs / Cost Considerations | Secret Storage |
|---|---|---|---|
| **A. Cloudflare Calls / Realtime TURN** | Zero server ops, global anycast edge, fits existing Cloudflare Worker stack | Usage-based relay bandwidth after any free allowance — **requires owner billing approval** | `wrangler secret put TURN_KEY_ID` & `TURN_API_TOKEN` |
| **B. Self-Hosted `coturn` (VPS)** | Predictable flat VM cost, full control over ACLs & TLS | Requires VM maintenance, TLS cert renewal, firewall rules, and RFC1918 deny-lists | `wrangler secret put TURN_STATIC_SECRET` + `TURN_URLS` var |
| **C. STUN-Only (Current v1.0.0)** | Zero cost, zero extra secrets | Fails behind symmetric NATs / strict corporate firewalls | None |

---

## 4. Security & Abuse Prevention Requirements

1. **Exact Origin Check:** `/turn-credentials` must enforce `isOriginAllowed(origin, env.ALLOWED_ORIGINS)` and reject missing or unlisted origins with HTTP `403`.
2. **CORS Headers:** Return `Access-Control-Allow-Origin` echoed strictly for allowed origins only (`Vary: Origin`), never `*`.
3. **Cache Protection:** Always respond with `Cache-Control: no-store`.
4. **Short TTL:** Default to `1800–3600` seconds (30–60 min), never multi-day static credentials.
5. **Rate Limiting:** Because **user authentication and room authorization are NOT implemented in v1.0.0**, rate-limit `/turn-credentials` per client IP / room ID (e.g., Cloudflare Rate Limiting rule or DO counter) to limit bandwidth-theft risk. Note clearly that without user auth, public room origins can still request credentials up to the rate limit.
6. **Input Validation & Filtering:** Frontend `buildIceServers()` already filters candidate URLs against `^(?:stuns?|turns?):` and rejects malformed entries.
7. **Graceful Degradation:** If `/turn-credentials` fails or returns HTTP `404`/`503`, fall back cleanly to STUN-only mode and surface a non-fatal status hint — never crash the board.
8. **No Secrets in Code or Bundles:** Verify `dist/assets/*.js` contains zero tokens or static passwords before release.

---

## 5. Phased Implementation Plan (Execute Only After Approval)

### Phase T1 — Worker Endpoint (`worker/signaling.js`)
- Add route `POST /turn-credentials` (with CORS `OPTIONS` preflight for exact `ALLOWED_ORIGINS`).
- Validate `room` query/body param via `isValidRoomId()`.
- Require configured secrets (`env.TURN_KEY_ID` + `env.TURN_API_TOKEN` for Option A, or `env.TURN_STATIC_SECRET` + `env.TURN_URLS` for Option B); return HTTP `503` if unconfigured.
- Generate short-lived credentials and return `{ iceServers, ttl }`.
- Enforce rate limit and `Cache-Control: no-store`.

### Phase T2 — Client Runtime Fetch (`src/networking/turn-client.js` + `src/app/main.js`)
- Add a tiny ES module `fetchTurnIceServers(signalingUrl, roomId)` deriving `https://` origin from the configured `wss://` signaling URL.
- Enforce a short request timeout (e.g., `4000 ms`), validate response shape, and cache in memory until `ttl - 120s` (never persist credentials in `localStorage` or IndexedDB).
- Pass returned `iceServers` into `getSignalingConfig({ iceServers })` before opening WebRTC connections in `CollabSession`.
- Keep local-only / `BroadcastChannel` / STUN-only fallback untouched when no signaling URL or TURN endpoint is available.

### Phase T3 — Testing & Verification
- **Unit tests (Vitest):** mock Worker secret missing (`503`), disallowed origin (`403`), valid ephemeral response shaping, client cache expiry, invalid URL filtering, timeout fallback to STUN-only.
- **Live verification (after approval & provisioning):** test two devices across Wi-Fi and 4G/5G hotspot; confirm `relay` candidate pair in `chrome://webrtc-internals` when direct P2P is blocked.

### Phase T4 — Documentation Update
- Update `docs/deployment.md`, `docs/security.md`, and `docs/final-verification-report.md` with exact live TURN verification results and bandwidth monitoring notes.
