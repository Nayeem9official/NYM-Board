# NYM Board Architecture

**Brand:** NYM TECH  
**Product:** NYM Board  
**Tagline:** Think Together. Create Together.

## Current Architecture Status (Phases 1–5)

### Implemented Modules
- **Foundation (Phase 1):** Pure HTML5, modern CSS3 design system (`assets/css/`), Vanilla JavaScript (ES Modules), Vite dev/build (`base: './'` for GitHub Pages), dot-grid high-DPI Canvas 2D renderer, `DocStore` (Yjs CRDT + `Y.UndoManager`), pure-JS syntax lint (`scripts/lint.mjs`), Vitest unit tests.
- **Canvas Engine (Phase 2):** Pen, eraser, rectangle, ellipse, line, arrow, text, sticky notes, multi-select, move, resize, rotate, PNG export, validated JSON export/import.
- **Persistence & Recovery (Phase 3):** IndexedDB storage (`documents`, `snapshots`, `meta`), debounced autosave, monotonic revision stale-write guard, backup snapshot recovery, independent board CRUD.
- **UI/UX Polish (Phase 4):** Responsive dark tool dock, contextual selection toolbar, collapsible properties inspector, board search, keyboard shortcuts modal, accessible focus trapping.
- **Real-Time Collaboration Engine (Phase 5):**
  - `src/collaboration/awareness.js`: Ephemeral presence & throttled cursor broadcasts.
  - `src/collaboration/message-protocol.js`: Versioned protocol envelopes, chunking/reassembly, size caps, deduplication.
  - `src/collaboration/collab-session.js`: Unified orchestrator connecting `DocStore`, `AwarenessStore`, `BroadcastTransport`, `SignalingClient`, and `WebRTCManager`.
  - `src/networking/broadcast-transport.js`: Same-browser cross-tab fallback (does **not** sync across devices).
  - `src/networking/signaling-client.js`: Validated WebSocket signaling client with heartbeat, timeouts, and exponential backoff.
  - `src/networking/webrtc-manager.js`: Reliable ordered `RTCDataChannel` mesh with polite-peer glare handling, ICE buffering, timeout, and reconnect backoff.
  - `worker/signaling.js` & `worker/wrangler.toml`: Independently deployable Cloudflare Worker + **Durable Objects** (`SignalingRoom`) signaling server.

See [collaboration.md](./collaboration.md) and [security.md](./security.md) for architecture, STUN/TURN requirements, deployment, and security limitations.

### Not Yet Deployed / Verified Externally
- Live Cloudflare Worker deployment and real cross-network WebRTC/TURN relay testing require external hosting/credentials outside this workspace.
- Playwright browser end-to-end tests across independent browser sessions are planned for Phase 6.
