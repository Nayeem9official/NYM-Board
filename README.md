# NYM Board

**NYM TECH** — *Think Together. Create Together.*

A collaborative real-time whiteboard built with pure HTML5, CSS3, Vanilla JavaScript (ES Modules), HTML5 Canvas 2D, and Yjs. Vite is used strictly as a lightweight development server and bundler.

> **Status:** Phase 1 foundation complete. Multi-device WebRTC sync, Cloudflare Workers (Durable Objects) signaling, IndexedDB persistence, and drawing tools are planned for subsequent phases and are not yet deployed or enabled.

## Scripts

```bash
npm run dev      # Start Vite dev server on port 3000
npm run build    # Build static dist/ bundle (base: './' for GitHub Pages)
npm run lint     # Run pure-JS syntax validation across modules
npm test         # Run Vitest unit tests
```

## Project Structure

```text
├── index.html
├── assets/
│   ├── css/           # Design tokens, reset, responsive layout, components
│   └── icons/         # Local SVG brand mark
├── src/
│   ├── app/           # Config, UI state container, ES module bootstrapper
│   ├── canvas/        # Viewport transforms and high-DPI Canvas 2D renderer
│   ├── collaboration/ # Yjs DocStore & UndoManager
│   ├── networking/    # Signaling & STUN/TURN config loader
│   ├── objects/       # Versioned board object schema & factories
│   ├── storage/       # IndexedDB schema constants
│   ├── tools/         # Tool definitions & keyboard shortcut map
│   ├── ui/            # Safe DOM workspace shell & inline SVG icon builder
│   └── utils/         # ID generation, strict validation, safe DOM helpers
├── scripts/           # Pure-JS syntax lint script
├── tests/unit/        # Vitest unit tests
└── docs/              # Architecture notes
```

## Deployment Notes

- **GitHub Pages:** `vite.config.js` configures `base: './'` and hash-based room routing (`#room=...`), making the static `dist/` output compatible with GitHub Pages project subpaths.
- **Cloudflare Workers (Phase 5):** Room signaling will be deployed independently via `worker/signaling.js` using Durable Objects. Configure `VITE_SIGNALING_URL` and optional `VITE_TURN_URL` at build time without embedding private secrets in client code.
