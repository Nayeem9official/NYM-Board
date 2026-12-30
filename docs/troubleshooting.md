# NYM Board Troubleshooting Guide

### Broken logo or blank page on GitHub Pages
- Ensure `vite.config.js` retains `base: './'`.
- Serve the contents of `dist/`, not the repository root.
- Run `npm run test:e2e` to confirm zero `404` responses under the `/nym-board/` subpath.

### Changes do not sync between two devices
- **Default mode (`Cross-tab only`) uses `BroadcastChannel`**, which only syncs tabs in the **same browser profile and origin**. It does not sync across different devices or networks.
- To sync across devices, deploy `worker/signaling.js` to Cloudflare Workers and configure `VITE_SIGNALING_URL` (or paste the `wss://` URL inside the **Room** modal).

### WebRTC connects on the same Wi-Fi but fails on corporate/mobile networks
- Symmetric NATs and strict firewalls block direct P2P WebRTC connections.
- Provision a TURN relay and supply short-lived ephemeral credentials server-side (see `docs/deployment.md`).

### Signaling connection shows `Reconnecting…` or `Offline`
- Verify the Worker `/health` endpoint responds with HTTP `200`.
- Check that your frontend origin is listed in `ALLOWED_ORIGINS` (if configured in `worker/wrangler.toml`).
- Confirm the signaling URL starts with `wss://` (HTTPS pages block insecure `ws://` connections).

### Local save status shows `Save failed` or `Storage unavailable`
- Private browsing modes or strict storage policies may disable or limit IndexedDB.
- Click the status badge or open **Boards** → **Retry save**.
- If quota is exceeded, export important boards via **Export → Export JSON** and delete unused local boards.

### JSON import rejected
- NYM Board only imports `.nym.json` / `.json` documents with `"format": "nym-board"` and `schemaVersion <= 1`.
- Files larger than `5 MB`, exceeding `10,000` objects, containing duplicate IDs, > `20,000` pen points per stroke, or > `10,000` characters per text object are rejected for safety.
