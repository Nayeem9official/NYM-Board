# NYM Board Deployment Guide

This guide covers separate deployment for the **frontend** (GitHub Pages), **signaling backend** (Cloudflare Workers + Durable Objects), and **WebRTC STUN/TURN networking**.

---

## 1. Frontend — GitHub Pages

### Build Configuration
- `vite.config.js` uses `base: './'` so built JS, CSS, and SVG assets resolve cleanly under project subpaths such as `https://<username>.github.io/<repo-name>/`.
- Room routing uses hash URLs (`#room=<id>`), requiring no server-side rewrite rules.
- All local UI assets (such as the topbar brand mark) are ES-module-imported so Vite hashes and embeds/copies them reliably into `dist/assets/`.

### Build Steps
```bash
npm install
# Optional: point production build at your deployed Cloudflare Worker
VITE_SIGNALING_URL="wss://nym-board-signaling.<your-subdomain>.workers.dev" npm run build
```

Verify `dist/`:
- `dist/index.html`
- `dist/assets/index-*.js`
- `dist/assets/index-*.css`
- `dist/assets/nym-board-mark-*.svg`

Publish the contents of `dist/` to GitHub Pages (via `gh-pages` branch or GitHub Actions `actions/upload-pages-artifact` + `actions/deploy-pages`). Never commit secrets into the repository or `VITE_*` variables.

---

## 2. Backend — Cloudflare Workers + Durable Objects

The signaling server lives independently under `worker/` and is **not** bundled by Vite.

### Required Bindings (`worker/wrangler.toml`)
- `SIGNALING_ROOM` → Durable Object class `SignalingRoom`
- Migration tag `v1` registering `new_sqlite_classes = ["SignalingRoom"]`

### Optional Environment Configuration
Set `ALLOWED_ORIGINS` in `worker/wrangler.toml` (comma-separated, no trailing slashes) to restrict WebSocket upgrades to trusted origins:

```toml
[vars]
ALLOWED_ORIGINS = "https://<username>.github.io,http://localhost:3000"
```

### Deploy & Verify
```bash
cd worker
npx wrangler deploy
```

Health check verification:
```bash
curl -i https://nym-board-signaling.<your-subdomain>.workers.dev/health
# Expected: HTTP 200 {"ok":true,"service":"nym-board-signaling"}
```

Expected WebSocket validation checks:
- Invalid room ID (`/ws?room=ab&peerId=peer_test1`) → HTTP `400`
- Unlisted `Origin` (when `ALLOWED_ORIGINS` is set) → HTTP `403`
- Non-WebSocket request to `/ws` with valid params → HTTP `426`

---

## 3. Networking — STUN & TURN

### Default STUN Servers
NYM Board defaults to public Google STUN servers (`stun:stun.l.google.com:19302`, `stun:stun1.l.google.com:19302`) for direct NAT traversal discovery.

### When TURN Is Required
STUN alone **cannot** traverse symmetric NATs or strict corporate/campus firewalls. For reliable cross-network WebRTC DataChannels, provision a TURN relay (such as **Cloudflare Calls TURN** or self-hosted **coturn**).

### Secure Credential Management
- **Never** hardcode static TURN usernames/passwords in frontend code or `VITE_*` variables (everything in `VITE_*` is public in the compiled JS bundle).
- Mint short-lived, ephemeral TURN credentials from a trusted backend endpoint and pass them at runtime to `getSignalingConfig({ iceServers })`.
- Optional non-secret env vars supported at build time:
  - `VITE_STUN_URLS=stun:stun.example.com:3478`
  - `VITE_TURN_URLS=turn:turn.example.com:3478`
- Users may also set a custom `wss://` signaling URL at runtime inside the **Room** modal (saved in `localStorage` under `nym-board:signaling-url`).
