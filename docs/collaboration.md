# NYM Board Collaboration Architecture

## Overview

NYM Board separates **document truth**, **presence**, **transport**, and **signaling**:

1. **Document State (`src/collaboration/doc-store.js`)**  
   Yjs CRDT (`Y.Doc` with `Y.Map('objects')`, `Y.Array('order')`, `Y.Map('meta')`) is the single source of truth for board content.
   - Local edits use origin `'local'` and are tracked by `Y.UndoManager`.
   - Remote updates are applied with origin `'remote'`, so they never enter local undo history and are never echoed back to peers.
   - Hydration from IndexedDB uses origin `'hydrate'` and clears the undo stack.

2. **Awareness & Cursors (`src/collaboration/awareness.js`)**  
   Ephemeral presence `{ peerId, name, color, cursor, ts }` is kept outside the Yjs document history. Cursor broadcasts are throttled (~20 Hz) and stale peers are pruned after 15 seconds.

3. **Message Protocol (`src/collaboration/message-protocol.js`)**  
   Versioned envelopes (`v: 1`) for `sync-step-1`, `sync-step-2`, `yjs-update`, `awareness`, `leave`, and `chunk`.
   - Payloads larger than 14 KB are automatically chunked for safe WebRTC DataChannel SCTP delivery and reassembled with strict byte/count limits.
   - Bounded FIFO `MessageDeduplicator` prevents replay/duplicate application.

4. **Same-Browser Fallback (`src/networking/broadcast-transport.js`)**  
   Uses `BroadcastChannel('nym-board:<roomId>')` to synchronize tabs within the **same browser profile and origin**.  
   **Limitation:** `BroadcastChannel` does **not** synchronize across different devices, browsers, or networks.

5. **WebRTC DataChannels (`src/networking/webrtc-manager.js`)**  
   Reliable, ordered `RTCDataChannel` (`nym-sync`) mesh for peer-to-peer Yjs updates and presence.
   - Polite-peer glare resolution (`selfId > remotePeerId`).
   - ICE candidate buffering prior to `setRemoteDescription`.
   - Connection timeout and bounded exponential reconnection backoff.

6. **Cloudflare Workers + Durable Objects Signaling (`worker/signaling.js`)**  
   Stateful `SignalingRoom` Durable Object coordinates room membership (`welcome`, `peer-joined`, `peer-left`) and relays WebRTC SDP/ICE messages point-to-point. It does **not** render the canvas or store Yjs document content.

## STUN / TURN Requirements

Default STUN servers (`stun:stun.l.google.com:19302`, `stun:stun1.l.google.com:19302`) only discover public IP mappings and **fail** behind symmetric NATs or strict corporate firewalls.

For reliable cross-network collaboration:
1. Configure a TURN relay server (e.g. Cloudflare Calls TURN or self-hosted `coturn`).
2. **Never embed static/private TURN credentials in frontend code or `VITE_*` variables.**
3. Mint short-lived, ephemeral TURN credentials server-side and pass them via runtime configuration to `getSignalingConfig({ iceServers })`.

Public frontend env vars (optional, non-secret only):
- `VITE_SIGNALING_URL=wss://nym-board-signaling.<subdomain>.workers.dev`
- `VITE_STUN_URLS=stun:stun.example.com:3478`
- `VITE_TURN_URLS=turn:turn.example.com:3478`

Users can also paste a Worker `wss://` URL at runtime inside the Room dialog (stored in `localStorage` under `nym-board:signaling-url`).

## Deploying the Signaling Worker

From the `worker/` directory (independent of the GitHub Pages frontend build):

```bash
cd worker
npx wrangler deploy
```

Optionally set `ALLOWED_ORIGINS` in `worker/wrangler.toml` (comma-separated) to restrict WebSocket upgrades to your GitHub Pages and local dev origins.
