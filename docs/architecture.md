# NYM Board Architecture

**Brand:** NYM TECH  
**Product:** NYM Board  
**Tagline:** Think Together. Create Together.

## Phase 1 Foundation Status

This document accurately reflects the current Phase 1 repository state.

### Implemented in Phase 1
- Pure HTML5, modern CSS3 design system (`assets/css/`), and Vanilla JavaScript (ES Modules) architecture.
- Vite used strictly as a lightweight development server and bundler (`base: './'` for GitHub Pages subpath compatibility).
- Modular folder structure separating app lifecycle, Canvas 2D rendering, coordinate transforms, document schema, Yjs CRDT store, tool metadata, UI chrome, signaling config, storage constants, and validation helpers.
- High-DPI HTML5 Canvas 2D engine with `ResizeObserver`, dirty-flag `requestAnimationFrame` scheduling, dot grid, origin guide, pan, and anchor-preserving zoom.
- Yjs-backed `DocStore` with `Y.Map('objects')`, `Y.Array('order')`, `Y.UndoManager`, and strict schema validation.
- Pure-JS syntax lint (`scripts/lint.mjs`) and Vitest unit tests covering viewport math, validation, and Yjs synchronization/undo.

### Planned (Not Yet Implemented)
- **Phase 2:** Freehand pen, eraser, shapes, text, sticky notes, selection/transform handles, object rendering, PNG export, and JSON import/export.
- **Phase 3:** IndexedDB persistence, debounced autosave, versioned loading, and crash/refresh recovery.
- **Phase 4:** Contextual object inspectors, keyboard accessibility refinements, and full responsive UI polish.
- **Phase 5:**
  - `worker/signaling.js`: Cloudflare Worker + **Durable Objects** for stateful WebSocket room coordination and SDP/ICE message relay.
  - WebRTC DataChannels for peer-to-peer Yjs state/update transport and awareness cursors/presence.
  - Graceful `BroadcastChannel` same-browser multi-tab fallback when no live signaling URL is configured.
- **Phase 6:** Playwright E2E test suite, security audit documentation, and deployment runbooks.

## Networking & STUN/TURN Requirements

- Cloudflare Worker **Durable Objects** coordinate room membership and WebSocket signaling only. They do **not** render the canvas or replace Yjs as the document source of truth.
- Public STUN servers cannot traverse symmetric NATs or strict corporate firewalls. Production multi-device deployments require a TURN relay configured via environment/runtime configuration without embedding private credentials in frontend code.
