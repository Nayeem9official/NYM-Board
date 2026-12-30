# NYM Board v1.0.0 — Production Deployment Checklist

Use this checklist before and during any live production deployment. **Do not proceed with live deploys, GitHub pushes, or paid service activations without explicit owner approval.**

---

## A. Pre-Deployment Verification & Approvals
- [ ] Explicit owner approval obtained for:
  - [ ] GitHub repository push / GitHub Pages publishing
  - [ ] Cloudflare Workers + Durable Objects deployment
  - [ ] Any paid plan or TURN relay billing activation (if applicable)
- [x] `npm run lint` passed locally (50 JavaScript modules, 0 syntax errors)
- [x] `npm test` passed locally (16 test files, 55/55 tests passing)
- [x] `npm run build` succeeded locally (`dist/` generated with `base: './'`)
- [x] `bun audit` passed locally (0 vulnerabilities across 234 packages)
- [x] `npm run test:e2e` passed locally in headless Chromium (11/11 tests against `/NYM-Board/`)
- [x] Source code scanned: zero hardcoded secrets, API keys, passwords, or private emails
- [ ] Explicit product sign-off acknowledging known v1.0.0 limitations:
  - Room IDs are **not** user authentication or authorization.
  - Application-layer **E2EE is NOT implemented**.
  - No formal security certification is claimed.

---

## B. Cloudflare Workers + Durable Objects Setup
- [ ] Confirm Cloudflare account & `workers.dev` subdomain (or custom domain DNS)
- [ ] Confirm `worker/wrangler.toml`:
  - [x] `name = "nym-board-signaling"`
  - [x] `main = "signaling.js"`
  - [x] `compatibility_date = "2026-01-01"`
  - [x] Durable Object binding `SIGNALING_ROOM` → `SignalingRoom`
  - [x] Migration `tag = "v1"`, `new_sqlite_classes = ["SignalingRoom"]`
  - [x] `[vars] ALLOWED_ORIGINS = "https://nayeem9official.github.io"` configured (exact origin, no `/NYM-Board/` subpath or trailing slash) with isolated `[env.dev]` (`http://localhost:3000`)
- [x] Manual GitHub Actions Worker workflow prepared (`.github/workflows/deploy-worker.yml` using `cloudflare/wrangler-action@v4`, `dry_run` default `true`, guardrails + smoke tests)
- [ ] Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub Repository Secrets (never in chat or code)
- [ ] Run `cd worker && npx wrangler deploy --dry-run` (or GitHub Actions `dry_run: true`) and confirm binding/migration output
- [ ] *(Only after approval)* Confirm no Worker named `nym-board-signaling` exists, then run `npx wrangler deploy` or GitHub Actions `dry_run: false`
- [ ] Record live Worker hostname (`wss://<worker-host>`)

### Live Worker Smoke Tests (Pending Live Deployment)
- [ ] `GET https://<worker-host>/health` → HTTP `200` `{"ok":true,"service":"nym-board-signaling"}`
- [ ] `GET https://<worker-host>/unknown` → HTTP `404`
- [ ] `GET /ws` with unlisted `Origin` → HTTP `403`
- [ ] `GET /ws` with missing `Origin` (when `ALLOWED_ORIGINS` set) → HTTP `403`
- [ ] `GET /ws?room=ab&peerId=peer_test_1` with allowed `Origin` → HTTP `400`
- [ ] `GET /ws?room=test_room_1&peerId=peer_test_1` (non-WS) with allowed `Origin` → HTTP `426`

---

## C. TURN Relay Provisioning (For Cross-Network Reliability)
- [x] Architecture & phased implementation plan documented (`docs/turn-credential-plan.md`)
- [ ] Decide TURN provider: Cloudflare Calls/Realtime TURN **or** self-hosted `coturn`
- [ ] *(Only after approval)* Enable service / confirm free-tier vs. billing limits
- [ ] Store TURN provider secrets **only** via `npx wrangler secret put ...` or backend environment — **never** in `wrangler.toml`, `VITE_*`, or Git
- [ ] Implement server-side ephemeral credential endpoint (note: **not yet implemented** in v1.0.0) and verify frontend passes runtime `{ urls, username, credential }` to `getSignalingConfig({ iceServers })`
- [ ] Verify no static TURN credentials appear inside `dist/assets/*.js`

---

## D. GitHub Pages Frontend Deployment
- [x] `vite.config.js` retains `base: './'`
- [x] Topbar SVG brand mark uses ES module import (subpath-safe)
- [x] GitHub Actions workflow prepared (`.github/workflows/deploy-pages.yml` using `bun.lock` + `setup-bun`)
- [ ] Enable **Settings → Pages → Source: GitHub Actions** and configure `VITE_SIGNALING_URL` as a public Repository Variable (`wss://<worker-host>`) — not a Secret
- [ ] Run `VITE_SIGNALING_URL="wss://<worker-host>" npm run build`
- [ ] Inspect `dist/` (`index.html`, `assets/index-*.js`, `assets/index-*.css`, `assets/nym-board-mark-*.svg`)
- [ ] *(Only after approval)* Publish `dist/` via GitHub Actions workflow or `gh-pages` branch
- [ ] Open live GitHub Pages URL and confirm:
  - [ ] Zero console errors or `404` responses
  - [ ] Logo, CSS, and JS load cleanly under subpath
  - [ ] WebSocket connects over `wss://` (HTTP `101 Switching Protocols`)

---

## E. Post-Deployment Validation & Sign-Off
- [ ] Complete `docs/cross-device-test-plan.md` across two physical devices and two networks
- [ ] Verify real browser behavior on Chromium, **Firefox**, and **Safari/WebKit**
- [ ] Verify `npx wrangler tail` shows no unexpected errors or rate-limit loops
- [ ] Record rollback target (previous Worker version ID + previous GitHub Pages commit SHA)
- [ ] Update `docs/release-notes.md` and `docs/final-verification-report.md` with real live results before removing the "Release Candidate" label
