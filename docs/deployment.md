# NYM Board v1.0.0 — Production Deployment Guide

This guide covers audited production configuration and step-by-step deployment instructions for:
1. **Signaling Backend** — Cloudflare Workers + Durable Objects (`worker/`)
2. **Frontend** — GitHub Pages (`dist/`)
3. **WebRTC Networking** — STUN & TURN Relay with ephemeral credentials

> **Approval Gate:** Do **not** deploy to Cloudflare, push to GitHub, activate paid services (e.g., Workers Paid or TURN relay bandwidth), or publish GitHub Pages without explicit project-owner approval.

> **Security & Verification Disclaimer:**
> - Room IDs (`#room=<id>`) are shareable coordination identifiers — **user authentication and room authorization are NOT implemented**.
> - Application-layer **End-to-End Encryption (E2EE) is NOT implemented**.
> - Automated tests run in this workspace are **local/headless verification only** and do **not** constitute live production verification.

---

## 1. Audited Configuration Status

| Component | File | Current State | Production Action Needed |
|---|---|---|---|
| Worker name & entrypoint | `worker/wrangler.toml` | `name = "nym-board-signaling"`, `main = "signaling.js"`, `compatibility_date = "2026-01-01"` | Verify Worker name and Cloudflare account subdomain before deploying |
| Durable Object binding | `worker/wrangler.toml` & `worker/signaling.js` | `SIGNALING_ROOM` → class `SignalingRoom` (matches `env.SIGNALING_ROOM`) | Ready |
| DO migration | `worker/wrangler.toml` | `tag = "v1"`, `new_sqlite_classes = ["SignalingRoom"]` | Ready (SQLite-backed DO; do not rename class after first deploy without a migration) |
| Origin restriction | `worker/wrangler.toml` | `[vars] ALLOWED_ORIGINS = "https://nayeem9official.github.io"` (exact origin, no subpath/trailing slash); isolated `[env.dev]` allows `http://localhost:3000` | Configured (not yet deployed) |
| Custom route / domain | `worker/wrangler.toml` | Not specified (defaults to `*.workers.dev`) | Optional: configure custom domain or `routes` in Cloudflare dashboard / `wrangler.toml` |
| DO WebSocket handling | `worker/signaling.js` | Standard `ws.accept()` with in-memory `_sessions` map | Works as-is; note non-hibernated WebSockets keep the DO active while connected (check plan limits/usage) |
| Worker routes | `worker/signaling.js` | `GET /health` (200 JSON) and `GET /ws?room=<id>&peerId=<id>` (WebSocket upgrade) | All other paths return `404` |
| TURN credential endpoint | `worker/signaling.js` | **Not implemented** (architecture plan in `docs/turn-credential-plan.md`) | Required before authenticated TURN works automatically in production |
| Frontend build base path | `vite.config.js` | `base: './'` (GitHub Pages subpath-safe) | Ready |
| Build-time env vars | `src/networking/signaling-config.js` | Reads `VITE_SIGNALING_URL`, `VITE_STUN_URLS`, `VITE_TURN_URLS`, `VITE_TURN_URL` | Set non-secret `VITE_SIGNALING_URL` as GitHub Repo Variable before Pages deploy |
| Runtime signaling override | `src/networking/signaling-config.js` | `localStorage` key `nym-board:signaling-url` (auto-appends `/ws` if omitted) | Users can override per browser in the **Room** modal; clearing accurately reports build-time fallback |
| GitHub Actions workflow | `.github/workflows/deploy-pages.yml` | **Created** (`setup-bun` + `bun.lock` frozen install, lint, test, build, artifact upload, deploy) | Enable **Settings → Pages → Source: GitHub Actions** and approve push to `main` |
| `.env.example` | `.env.example` | Contains only `GEMINI_API_KEY` and `APP_URL` (AI Studio template) | Do **not** commit real secrets; define `VITE_*` only in GitHub Repo Variables |

---

## 2. Step-by-Step: Cloudflare Workers + Durable Objects Deployment

The signaling server lives independently under `worker/` and is **not** bundled by Vite.

### Prerequisites
- A Cloudflare account with Workers enabled (free tier supports SQLite-backed Durable Objects with daily quotas; confirm current limits before activating paid plans).
- Node.js + `wrangler` CLI (`npx wrangler` inside `worker/`).
- No secrets are required in source code.

### Step 1 — Verify `ALLOWED_ORIGINS` (Configured for Production)
`worker/wrangler.toml` is configured with the exact production GitHub Pages origin (scheme + host only, **no** `/NYM-Board/` subpath and **no** trailing slash) plus an isolated `[env.dev]` section (`http://localhost:3000`):

```toml
[vars]
ALLOWED_ORIGINS = "https://nayeem9official.github.io"
```

For local Worker development without weakening production rules:
```bash
cd worker
npx wrangler dev --env dev
```

Notes:
- Origin matching is exact and compares the HTTP `Origin` header (`https://nayeem9official.github.io` — browsers omit the `/NYM-Board/` path from `Origin`).
- If `ALLOWED_ORIGINS` is set, requests with missing, trailing-slash, subpath, or unlisted `Origin` headers receive HTTP `403`.

### Step 2 — Optional Custom Route / Domain
By default, deploying exposes:
```text
https://nym-board-signaling.<your-workers-subdomain>.workers.dev
wss://nym-board-signaling.<your-workers-subdomain>.workers.dev/ws
```
To use a custom domain (e.g., `signal.example.com`), add a Custom Domain in Cloudflare Workers settings or configure `routes` in `worker/wrangler.toml` after confirming DNS ownership.

### Step 3 — Dry-Run Validation (No Live Deploy)
```bash
cd worker
npx wrangler deploy --dry-run
```
Confirm Wrangler reports:
- Entrypoint: `signaling.js`
- Binding: `SIGNALING_ROOM` (Durable Object `SignalingRoom`)
- Migration: `v1` (`new_sqlite_classes = ["SignalingRoom"]`)

### Step 4 — Deploy Worker (Requires Owner Approval)

#### Option A — GitHub Actions (Recommended, Android/Mobile-Friendly — Zero CLI Required)
A manual-only workflow is prepared at **`.github/workflows/deploy-worker.yml`** using the official **`cloudflare/wrangler-action@v4`**:
1. Add two Repository **Secrets** in `nayeem9official/NYM-Board` (**Settings → Secrets and variables → Actions → Secrets**):
   - `CLOUDFLARE_API_TOKEN` (scoped Edit Cloudflare Workers token — never paste in chat or source code)
   - `CLOUDFLARE_ACCOUNT_ID`
2. Open **Actions → Deploy NYM Board Signaling Worker → Run workflow**:
   - First run with `dry_run: true` (default) to validate `worker/wrangler.toml` guardrails, lint, unit tests, and `wrangler deploy --dry-run`.
   - Confirm in Cloudflare Dashboard that no existing NYM TECH Worker is named `nym-board-signaling`.
   - Only after approval, run again with `dry_run: false` (and optionally pass `worker_url` to execute live `/health`, `404`, `403`, `400`, `426`, and WebSocket `welcome` handshake checks automatically).

#### Option B — Local CLI
```bash
cd worker
npx wrangler login
npx wrangler deploy
```
Record the deployed `wss://` base URL (e.g., `wss://nym-board-signaling.<your-workers-subdomain>.workers.dev`).

### Step 5 — Live Worker Smoke Checks
Replace `<WORKER_HOST>` and `<FRONTEND_ORIGIN>` with your real values:

```bash
# 1. Health endpoint -> Expected: HTTP 200 {"ok":true,"service":"nym-board-signaling"}
curl -i "https://<WORKER_HOST>/health"

# 2. Unknown path -> Expected: HTTP 404
curl -i "https://<WORKER_HOST>/unknown"

# 3. Disallowed origin -> Expected: HTTP 403
curl -i -H "Origin: https://untrusted.example" \
  "https://<WORKER_HOST>/ws?room=test_room_1&peerId=peer_test_1"

# 4. Allowed origin, invalid room ID -> Expected: HTTP 400
curl -i -H "Origin: <FRONTEND_ORIGIN>" \
  "https://<WORKER_HOST>/ws?room=ab&peerId=peer_test_1"

# 5. Allowed origin, valid params, non-WebSocket HTTP GET -> Expected: HTTP 426
curl -i -H "Origin: <FRONTEND_ORIGIN>" \
  "https://<WORKER_HOST>/ws?room=test_room_1&peerId=peer_test_1"
```

Note: Rate limits (`40` messages / `5s`), payload caps (`64 KB`), and room capacity (`24` peers) are enforced server-side. No board content is stored in the Durable Object.

---

## 3. Step-by-Step: GitHub Pages Frontend Deployment

### Environment Variables (Public, Non-Secret Only)
Vite embeds every `VITE_*` variable into the public browser JS bundle. **Never place API keys, tokens, or TURN passwords in `VITE_*`.**

| Variable | Required | Purpose | Example |
|---|---|---|---|
| `VITE_SIGNALING_URL` | Recommended for prod | Default Cloudflare Worker WebSocket URL | `wss://nym-board-signaling.<subdomain>.workers.dev` |
| `VITE_STUN_URLS` | Optional | Override default Google STUN URLs (comma-separated) | `stun:stun.example.com:3478` |
| `VITE_TURN_URLS` | Optional | Add TURN server URL(s) **without** credentials | `turn:turn.example.com:3478,turns:turn.example.com:5349` |

Notes:
- `buildSignalingWebSocketUrl()` accepts either `wss://host` or `wss://host/ws` and normalizes to `/ws`.
- If `VITE_SIGNALING_URL` is omitted, users default to same-browser `BroadcastChannel` (`Cross-tab only`) unless they paste a `wss://` URL in the **Room** modal.
- Runtime overrides entered in the **Room** modal are stored in `localStorage` under `nym-board:signaling-url`.

### Step 1 — Pre-Build Verification (Local)
```bash
npm install
npm run lint
npm test
VITE_SIGNALING_URL="wss://<WORKER_HOST>" npm run build
```

Verify `dist/` contains:
- `dist/index.html`
- `dist/assets/index-*.js`
- `dist/assets/index-*.css`
- `dist/assets/nym-board-mark-*.svg`

### Step 2 — Subpath Compatibility Check
Run the local E2E check against the built `dist/` served under `/NYM-Board/`:
```bash
npm run test:e2e
```
(This verifies local Chromium behavior only — not live GitHub Pages or cross-device networking.)

### Step 3 — Publish to GitHub Pages (Requires Owner Approval)
Option A — **GitHub Actions (workflow already prepared):** `.github/workflows/deploy-pages.yml` is ready in the repository and uses:
- `oven-sh/setup-bun@v2` + `bun install --frozen-lockfile` (matches the repository's `bun.lock`)
- `bun run lint` and `bun run test` before building
- `VITE_SIGNALING_URL: ${{ vars.VITE_SIGNALING_URL }}` and optional `VITE_STUN_URLS: ${{ vars.VITE_STUN_URLS }}`
- Asset verification (`dist/index.html` and `dist/assets/nym-board-mark-*.svg`)
- `actions/upload-pages-artifact@v3` (`path: dist`) and `actions/deploy-pages@v4`

Before running it, obtain owner approval to push, set **Settings → Pages → Source: GitHub Actions**, and add `VITE_SIGNALING_URL` under **Settings → Secrets and variables → Actions → Variables** (not Secrets, since it is public in the compiled bundle).

Option B — **Manual publish:** Push the compiled contents of `dist/` to the `gh-pages` branch and configure GitHub repository **Settings → Pages** to serve from that branch.

### Step 4 — Post-Publish Frontend Check
Open `https://nayeem9official.github.io/NYM-Board/` and verify:
- Zero `404` or mixed-content errors in DevTools Console/Network.
- Brand logo loads cleanly.
- `#room=<id>` share link opens the same room ID after reload.
- Browser connects via `wss://` to `<WORKER_HOST>` with HTTP `101 Switching Protocols`.

---

## 4. TURN Relay Configuration & Credential Provisioning

### Why TURN Matters
NYM Board defaults to two public Google STUN servers:
- `stun:stun.l.google.com:19302`
- `stun:stun1.l.google.com:19302`

STUN discovers direct paths on home Wi-Fi and simple NATs, but **cannot traverse symmetric NATs, many mobile carrier networks, or strict corporate/campus firewalls**. A TURN relay is required for reliable cross-network WebRTC DataChannels.

### Important Current Code Limitation
- In `src/networking/signaling-config.js`, `VITE_TURN_URLS` only adds `{ urls }` entries **without** `username` or `credential`.
- Most production TURN relays (Cloudflare Realtime/Calls TURN and `coturn`) require **short-lived, authenticated credentials** (`{ urls, username, credential }`).
- An automated backend endpoint to mint and fetch ephemeral TURN credentials is **not yet implemented** in `worker/signaling.js` or `src/app/main.js`. Do **not** work around this by hardcoding static TURN credentials in frontend code.
- See the full phased plan in [TURN Credential Architecture & Implementation Plan](./turn-credential-plan.md).

### Provisioning Options (Activate Only After Owner Approval)

#### Option A — Cloudflare Calls / Realtime TURN (Managed)
1. Enable TURN in the Cloudflare dashboard (note free tier allowance vs. paid bandwidth rates; obtain approval before enabling billing).
2. Generate a **TURN Key ID** and **API Token** in Cloudflare.
3. Store them **only as Cloudflare Worker secrets** (never in `wrangler.toml`, `.env`, or frontend code):
   ```bash
   cd worker
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_API_TOKEN
   ```
4. Implement a dedicated server-side endpoint (in a future approved change) that calls the Cloudflare TURN `credentials/generate-ice-servers` API with a short TTL (e.g., 1–4 hours), enforces origin validation & rate limiting, and returns `{ iceServers }` at runtime to `getSignalingConfig({ iceServers })`.

#### Option B — Self-Hosted `coturn` (VPS / Cloud VM)
1. Deploy `coturn` on a VM with a public IPv4/IPv6 address and valid TLS certificate (`turns:` on TCP/443 or 5349, UDP/3478).
2. Configure `use-auth-secret` with a strong random `static-auth-secret` stored exclusively on your backend (never in frontend code).
3. Mint time-limited HMAC-SHA1 credentials server-side (`username = "<expiry>:<id>"`, `credential = base64(hmac_sha1(secret, username))`) and pass the resulting `{ urls, username, credential }` object to `getSignalingConfig({ iceServers })` at runtime.
4. Restrict `coturn` peer relay ranges to block private/loopback IPs (`no-loopback-peers`, `no-multicast-peers`, `denied-peer-ip` for RFC1918/link-local ranges).

### Privacy Note
Direct peer-to-peer WebRTC exposes participant IP addresses to other peers in the room. Routing through TURN (`iceTransportPolicy: 'relay'`) hides IPs between peers but adds latency and relay bandwidth cost.

---

## 5. Rollback Procedure
- **Cloudflare Worker:** Run `npx wrangler rollback` inside `worker/` (or revert to a previous deployment version in the Cloudflare dashboard).
- **GitHub Pages:** Re-run the previous green Pages workflow or revert the `gh-pages` commit.
- **Emergency kill switch for cross-device traffic:** Set `ALLOWED_ORIGINS = "https://disabled.invalid"` in Worker vars to immediately block new WebSocket upgrades without deleting Durable Objects or user local IndexedDB boards.
