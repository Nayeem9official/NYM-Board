# NYM Board Release Notes — v1.0.0

**Release:** `1.0.0` (Controlled Production Release Candidate)  
**Brand:** NYM TECH — *Think Together. Create Together.*

## Included Capabilities
- **Canvas Engine:** Pure HTML5 Canvas 2D with high-DPI rendering, pan/zoom, freehand pen, eraser, rectangle, ellipse, line, arrow, text, sticky notes, multi-select, drag move, resize handles, rotation, layer ordering, duplicate, and clear board.
- **CRDT Document State:** Yjs-backed `DocStore` with `Y.UndoManager` isolating remote updates from local undo/redo history, symmetric `sync-step-1` / `sync-step-2` handshake, and self-healing `pendingStructs` catch-up.
- **Local Persistence & Recovery:** IndexedDB v1 storage with debounced autosave, monotonic revision stale-write protection, backup snapshots (3 per board), recovery fallback, and full local board management (create, open, rename, search, delete with confirmation).
- **Exports & Imports:** High-DPI PNG export (capped safely at `8192 px` per side), JSON export/import with strict schema validation and allow-list object sanitization.
- **Collaboration Engine:** `BroadcastChannel` same-browser cross-tab fallback, validated WebSocket signaling client, WebRTC DataChannel manager (glare handling, ICE buffering, chunking/reassembly, deduplication, reconnect backoff), ephemeral presence & remote cursors, and independently deployable Cloudflare Workers + Durable Objects signaling (`worker/signaling.js`).
- **UI & Accessibility:** Hybrid dark floating dock / light dot-grid canvas, contextual selection toolbar, collapsible style inspector, keyboard shortcuts modal, accessible dialog focus trapping, and responsive desktop/tablet/mobile layouts.

## Bugs Caught & Fixed During Phase 6 QA
1. **Production subpath logo 404:** Switched the topbar SVG brand mark from a raw string URL to an ES module asset import so Vite resolves it accurately in `dist/` and GitHub Pages subpaths.
2. **Yjs clock gap on join:** Completed the `sync-step-1` handshake bidirectionally (`_syncedPeers`) and added automatic catch-up when Yjs parks updates in `pendingStructs`, preventing a second tab's initial edits from stalling.
3. **Import/export hardening:** Added `sanitizeBoardObject()` allow-list cloning, bounds checks for pen points/text/opacity/fontSize, and a `8192 px` maximum PNG export canvas dimension.

## Verification Matrix (Exact Status)

| Check | Status | Details |
|---|---|---|
| Pure-JS Syntax Lint (`npm run lint`) | **Verified** | Passed across all JS/MJS modules (`node --check`). |
| Unit & Mocked Integration Tests (`npm test`) | **Verified** | Vitest passed (15 files / 51 tests). |
| Production Build (`npm run build`) | **Verified** | Vite built `dist/` cleanly with `base: './'`. |
| Dependency Audit (`bun audit`) | **Verified** | 0 vulnerabilities found across 234 packages. |
| Playwright E2E — Chromium Headless | **Verified** | 11/11 tests passed against built `dist/` served under `/nym-board/`. |
| Two-Tab Collaboration E2E (same browser) | **Verified** | `BroadcastChannel` room sync, concurrent editing, undo isolation, disconnect, and late-join recovery passed in Chromium. |
| Firefox & WebKit Browser Testing | **Unverified** | Browser binaries are not installed in this environment. |
| Live Cloudflare Worker Deployment | **Unverified** | Not deployed from this workspace. |
| Cross-Device / Cross-Network WebRTC + TURN | **Unverified** | Requires hosted Worker and TURN relay outside this environment. |

## Measured Performance (Headless Chromium, 1280×720, local `dist/`)
- Startup (`goto` → canvas/dock/topbar ready): **690.5 ms**
- 500-object JSON import + initial render: **146.5 ms**
- Average zoom/redraw frame time (500 objects, 10 frames): **16.8 ms** (max **22.0 ms**)
- JS heap used (500 objects): **9.5 MB**
- IndexedDB debounced save (500 objects): **133.8 ms**

*These measurements reflect headless Chromium on this test host and may vary across devices, mobile GPUs, and larger documents.*

## Known Limitations
- Room IDs are shareable capability strings, **not** user authentication or authorization.
- Application-layer End-to-End Encryption (E2EE) is **not** implemented.
- No security certification is claimed.
- `BroadcastChannel` does **not** sync across separate devices or networks.
- Live Cloudflare Worker hosting and TURN credential minting must be configured separately for production cross-device use.
