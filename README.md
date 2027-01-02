🎨 NYM-Board

Zero-Knowledge Encrypted, Peer-to-Peer Collaborative Whiteboard — Built for Speed, Privacy, and Global Scale.


🌐 Live Global App: https://nym-board.pages.dev
🏢 Built by: NYM Tech

🚀 Why NYM-Board?

Most collaborative whiteboards force account sign-ups, lock unlimited boards behind paywalls, or store sensitive diagrams in plaintext on central servers. NYM-Board takes a Local-First, Zero-Knowledge approach:
• Zero-Friction Instant Rooms: No accounts, no logins. Open the app and start drawing or share a cryptographic invite link in one click.
• True Zero-Knowledge E2EE (#k=...): Optional AES-GCM 256-bit room encryption where keys live strictly in the URL hash fragment—never transmitted to any HTTP server or edge worker.
• Unlimited Local-First Boards: Powered by IndexedDB and Yjs CRDTs, your boards work offline and merge conflict-free when reconnected.
• 60 FPS Edge Performance: Engineered with bounding-box viewport culling, dedicated cursor overlay layers, and SHA-256 content-addressed binary asset streaming.

✨ Key Features


🛡️ Cryptographic Security & Access Control

• End-to-End Encryption (E2EE): Client-side AES-GCM 256-bit payload encryption via Web Crypto API.
• Role-Based Signed Invites: Generate cryptographically signed Editor or Viewer (Read-Only) invite links backed by Ed25519 / ECDSA P-256 verification.
• Host Governance: One-click room registration, Epoch Revocation, instant Room Lockdown/Unlock, and Ownership Transfer.
• Strict Content Security Policy (CSP): Zero inline styles (style-src 'self'), zero innerHTML, and magic-byte validation for uploaded media.

⚡ High-Performance Canvas & Collaboration

• Conflict-Free Real-Time Sync: Dual-DocStore Yjs CRDT over WebRTC DataChannels (peer-to-peer) with automatic cross-tab BroadcastChannel synchronization.
• 60 FPS Rendering Engine: Spatial viewport culling + isolated cursor overlay canvas so large multi-user boards stay smooth even on mobile devices.
• Content-Addressed Media Pipeline: SHA-256 deduplicated IndexedDB asset store with paced chunked WebRTC transfer (bufferedAmount backpressure).
• Rich Vector Primitives & Diagramming: Freehand strokes, rectangles, ellipses, first-class diamonds, embedded shape labels (double-click to type inside shapes), straight/curved/orthogonal elbow snapping connectors, resizable sticky notes, frames/sections, object locking, grouping, and an interactive Minimap.
• Ephemeral Cloudflare Realtime TURN Relay: Short-lived `POST /turn-credentials` ICE relay provisioning with per-IP rate limiting so mobile 4G/5G CGNAT and corporate Wi-Fi peers connect reliably over WebRTC.

🎯 Developer & Team Superpowers

• Command Palette (`Ctrl/Cmd+K`) & Context Menu: Instant fuzzy command search plus right-click / mobile long-press actions for Align, Distribute, Z-Order layering, Grouping, Locking, and Quick Actions.
• Per-Client Non-Destructive Dark Mode (`Alt+Shift+D`): Independent per-client Light/Dark themes with automatic high-contrast export mapping without mutating shared CRDT document colors.
• Frame-to-Slide Presentation Mode (`F5`): Present frames like interactive slides with smooth animated camera transitions and a real-time Laser Pointer (`L`).
• Editable `.nym.svg` & Multi-Format Export/Import: 1-click Copy as PNG / Copy as SVG to Clipboard, Editable `.nym.svg` round-trip export/re-import (`#nym-board-scene` metadata), `.excalidraw` file importer, Mermaid.js flowchart export/import, and Workers AI diagram generation.
• Installable Offline PWA: Full Progressive Web App support with CSP-safe Service Worker caching for mobile and desktop.

🏗️ System Architecture

• `index.html` + `assets/css/` — Strict CSP layout & component themes (`data-theme="dark"`)
• `src/canvas/` — 60 FPS Canvas 2D renderer, viewport, minimap, SVG/PNG/Clipboard exporter, and `.excalidraw` importer
• `src/collaboration/` & `src/networking/` — Yjs CRDT store, E2EE/ECDSA security, WebRTC DataChannels, and Cloudflare TURN/Signaling clients
• `worker/` — Standalone Cloudflare Worker + SQLite Durable Objects signaling, Workers AI diagram proxy, and ephemeral TURN relay endpoint

🛠️ Tech Stack

• Frontend: Vanilla ES Modules, HTML5 2D Canvas (Layered), Strict CSP CSS
• CRDT & Sync: Yjs, WebRTC DataChannels, Ephemeral Cloudflare TURN Relay, BroadcastChannel API
• Cryptography: Native Web Crypto API (AES-GCM 256, Ed25519, ECDSA P-256, SHA-256, RFC 8785 JCS)
• Edge Backend: Cloudflare Workers, Durable Objects (SQLite storage + WebSocket Hibernation API), Workers AI
• Tooling & QA: Bun, Vite, Vitest, Wrangler, Playwright E2E, 250+ Unit & Real `workerd` Runtime Tests

💻 Local Development & Testing

```bash
# 1. Clone the repository
git clone https://github.com/Nayeem9official/NYM-Board.git
cd NYM-Board

# 2. Install dependencies
bun install

# 3. Run lint & Vitest unit/security suite (250+ tests)
bun run lint
bun run test

# 4. Run real Cloudflare workerd + Durable Object SQLite runtime tests
node tests/runtime/cloudflare-do-runtime.mjs

# 5. Build production bundle
bun run build
```

📄 License

Distributed under the MIT License. See LICENSE for more information.
Engineered with precision by Nayeem • NYM Tech
