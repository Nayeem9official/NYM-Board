# NYM Board Troubleshooting Guide

### Broken logo or blank page on GitHub Pages
- Ensure `vite.config.js` retains `base: './'`.
- Publish the contents of `dist/`, not the repository root.
- Confirm `dist/assets/nym-board-mark-*.svg` exists and is referenced by the built JS bundle.
- Run `npm run test:e2e` to confirm zero `404` responses under the `/nym-board/` subpath.

### Changes do not sync between two devices
- **Default mode (`Cross-tab only`) uses `BroadcastChannel`**, which only syncs tabs in the **same browser profile and origin**. It does **not** sync across different devices, incognito windows, different browsers, or different networks.
- To sync across devices, deploy `worker/signaling.js` to Cloudflare Workers and configure `VITE_SIGNALING_URL` at build time (or paste the `wss://` URL inside the **Room** modal on **both** devices).
- Confirm both devices opened the **exact same** `#room=<id>` hash URL (Room IDs are case-insensitive in Durable Object lookup, but must match `^[a-z0-9][a-z0-9_-]{3,47}$`).

### Worker returns HTTP `403`, `400`, `426`, `429`, or `500`
- **`403 Origin not allowed`:** `ALLOWED_ORIGINS` is set in `worker/wrangler.toml` and either the browser origin doesn't match exactly (omit trailing slashes and repo subpaths — e.g. `https://<user>.github.io`, not `https://<user>.github.io/<repo>/`) or a non-browser `curl` test omitted the `-H "Origin: ..."` header.
- **`400 Invalid room ID / peer ID`:** Check that `room` is 4–48 chars (`a-z`, `0-9`, `_`, `-`, starting with alphanumeric) and `peerId` is 4–80 chars.
- **`426 Expected WebSocket upgrade`:** A normal HTTP GET hit `/ws`. This confirms routing and validation passed; use a WebSocket client (`wss://`) to connect.
- **`429 Room is full`:** The Durable Object room already has the maximum `24` concurrent peers.
- **`500 Durable Object binding SIGNALING_ROOM is not configured`:** Confirm `[[migrations]]` and `[durable_objects]` bindings in `worker/wrangler.toml` were deployed together.

### Signaling connection shows `Reconnecting…`, `Offline`, or fails in HTTPS
- Verify `https://<worker-host>/health` returns HTTP `200`.
- Confirm the signaling URL starts with `wss://`. HTTPS pages (including GitHub Pages) block insecure `ws://` connections as mixed content.
- Check Cloudflare Worker logs (`npx wrangler tail` in `worker/`) for upgrade rejections or uncaught errors.
- Note: Clearing the runtime signaling URL inside the **Room** modal removes the `localStorage` override. If `VITE_SIGNALING_URL` was baked in at build time, the app falls back to that default signaling server and the toast now reports `"Custom signaling URL cleared — using default signaling server"`.

### WebRTC connects on the same Wi-Fi but fails on mobile/corporate networks
- Symmetric NATs and strict firewalls block direct P2P WebRTC connections.
- `WebRTCManager` times out after `12 seconds` and retries up to 3 times (`1.5s`, `3s`, `6s`) from the impolite peer.
- Check `chrome://webrtc-internals` on desktop Chromium to see whether `iceConnectionState` stops at `checking`/`failed` and whether any `relay` candidate appears.
- **TURN configuration trap:** Setting `VITE_TURN_URLS` alone only adds `{ urls }` without `username`/`credential`. Authenticated TURN relays reject unauthenticated allocations. Provision short-lived ephemeral credentials server-side (see `docs/deployment.md`). Note that the UI badge inspects whether a `turn:`/`turns:` URL is present, not whether valid credentials were accepted.

### One peer sees `Rate limit exceeded` or dropped updates
- The signaling Worker limits each socket to `40` messages per `5 seconds` and `64 KB` per JSON frame (used only for SDP/ICE handshake and pings, not drawing updates).
- WebRTC DataChannels cap decoded Yjs payloads at `1 MB` and chunked transfers at `2 MB`. Rapid huge imports may exceed these safety caps.

### Durable Object stays active / unexpected Worker usage
- `worker/signaling.js` uses standard `ws.accept()` with an in-memory `_sessions` map rather than the DO WebSocket Hibernation API. Long-lived idle tabs keep the Durable Object active until sockets close. Monitor usage in the Cloudflare dashboard before scaling up.

### Local save status shows `Save failed` or `Storage unavailable`
- Private browsing modes or strict browser storage policies may disable or limit IndexedDB.
- Click the status badge or open **Boards** → **Retry save**.
- If quota is exceeded, export important boards via **Export → Export JSON** and delete unused local boards.

### JSON import rejected
- NYM Board only imports `.nym.json` / `.json` documents with `"format": "nym-board"` and `schemaVersion <= 1`.
- Files larger than `5 MB`, exceeding `10,000` objects, containing duplicate IDs, > `20,000` pen points per stroke, or > `10,000` characters per text object are rejected for safety.

### Firefox or WebKit-specific glitches
- Automated E2E tests in this workspace ran on **Chromium only**. Before declaring broad browser support, manually verify Canvas pointer events, IndexedDB persistence, file downloads, and WebRTC DataChannels on Firefox and Safari/WebKit (see `docs/cross-device-test-plan.md`).
