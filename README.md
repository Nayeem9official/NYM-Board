# NYM Board

**NYM TECH** — *Think Together. Create Together.*  
**Version:** `1.0.0` (Controlled Production Release Candidate)  
**Target GitHub Pages URL:** `https://nayeem9official.github.io/NYM-Board/` (not yet published from this workspace)

A collaborative real-time whiteboard built with pure HTML5, modern CSS3, Vanilla JavaScript (ES Modules), HTML5 Canvas 2D, and Yjs. Vite is used strictly as a lightweight development server and bundler.

## Quick Start

```bash
npm install
npm run dev      # Start Vite dev server on port 3000
npm run lint     # Pure-JS syntax check across modules
npm test         # Vitest unit & mocked integration tests
npm run build    # Production static bundle in dist/ (base: './')
npm run test:e2e # Playwright E2E suite against built dist/ under /NYM-Board/
```

## Documentation

- [Architecture Overview](./docs/architecture.md)
- [Collaboration & Sync Protocol](./docs/collaboration.md)
- [Security Review & Limitations](./docs/security.md)
- [Deployment Guide (GitHub Pages, Cloudflare Workers, STUN/TURN)](./docs/deployment.md)
- [TURN Credential Implementation Plan](./docs/turn-credential-plan.md)
- [Production Deployment Checklist](./docs/production-deployment-checklist.md)
- [Cross-Device Real-Time Test Plan](./docs/cross-device-test-plan.md)
- [Final Verification Report](./docs/final-verification-report.md)
- [Troubleshooting Guide](./docs/troubleshooting.md)
- [Release Notes & Verification Matrix (v1.0.0)](./docs/release-notes.md)

## Project Structure

```text
├── index.html
├── assets/
│   ├── css/           # Design tokens, base reset, responsive layout, components
│   └── icons/         # Local SVG brand mark (ES-module imported by Vite)
├── src/
│   ├── app/           # Config, UI state container, ES module bootstrapper
│   ├── canvas/        # Viewport transforms, Canvas 2D renderer, PNG/JSON exporter
│   ├── collaboration/ # Yjs DocStore, AwarenessStore, protocol, CollabSession
│   ├── networking/    # Signaling config/client, WebRTCManager, BroadcastTransport
│   ├── objects/       # Versioned board object schema & geometry helpers
│   ├── storage/       # IndexedDB service, validation, persistence adapter
│   ├── tools/         # Tool definitions & pointer interaction controller
│   ├── ui/            # Safe DOM workspace shell, focus controller, SVG icons
│   └── utils/         # ID generation, strict validation, sanitization, DOM helpers
├── worker/
│   ├── signaling.js   # Cloudflare Worker + Durable Object WebSocket signaling
│   └── wrangler.toml  # Independent Worker deployment configuration
├── scripts/           # Pure-JS syntax lint script
├── tests/
│   ├── unit/          # Vitest unit & mocked integration tests
│   └── e2e/           # Playwright browser E2E & performance suite
└── docs/              # Architecture, collaboration, security, deployment & release docs
```

## Important Honest Limitations

- **Same-browser fallback vs. cross-device sync:** Without a deployed Cloudflare Worker URL, NYM Board syncs tabs in the **same browser profile** via `BroadcastChannel`. It does **not** sync across different devices or networks.
- **Not yet externally verified:** Live Cloudflare Worker deployment, real cross-device/cross-network WebRTC/TURN traversal, Firefox, and WebKit browser runs have **not** been executed from this workspace.
- **Security:** Room IDs are shareable links — **not** user authentication. Application-layer E2EE is **not** implemented.
