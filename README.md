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
• Rich Vector Primitives: Freehand strokes, smart shapes, dynamic snapping connectors/arrows, resizable sticky notes, frames/sections, object locking, and an interactive Minimap.

🎯 Developer & Team Superpowers

• Frame-to-Slide Presentation Mode (F5): Present frames like interactive slides with smooth animated camera transitions and a real-time Laser Pointer (L).
• One-Click Architecture Export: Export diagrams to Mermaid.js flowchart syntax (copied straight to clipboard), crisp SVG, or high-DPI 2x PNG.
• Installable Offline PWA: Full Progressive Web App support with CSP-safe Service Worker caching for mobile and desktop.

🏗️ System Architecture

Show Code
Download diagram SVG

🛠️ Tech Stack

• Frontend: Vanilla ES Modules, HTML5 2D Canvas (Layered), Strict CSP CSS
• CRDT & Sync: Yjs, WebRTC DataChannels, BroadcastChannel API
• Cryptography: Native Web Crypto API (AES-GCM 256, Ed25519, ECDSA P-256, SHA-256, RFC 8785 JCS)
• Edge Backend: Cloudflare Workers, Durable Objects (SQLite storage + WebSocket Hibernation API)
• Tooling & QA: Bun, Wrangler, Playwright E2E, 136+ Unit & Real workerd Runtime Tests

💻 Local Development & Testing

bash
# 1. Clone the repository
git clone https://github.com/Nayeem9official/NYM-Board.git
cd NYM-Board

# 2. Install dependencies
bun install

# 3. Run unit tests (136+ tests)
bun test

# 4. Run real Cloudflare workerd + Durable Object SQLite runtime tests
node tests/runtime/cloudflare-do-runtime.mjs

# 5. Build production bundle
bun run build
Use code with caution.

📄 License

Distributed under the MIT License. See LICENSE for more information.
Engineered with precision by Nayeem • NYM Tech
