# NYM Board Security Review & Limitations

This document accurately reflects the v1.0.0 security posture. **No formal security certification is claimed.**

## Controls Implemented & Verified

- **Safe DOM rendering:** UI nodes are built via `src/utils/dom.js` using `textContent` and `createTextNode`. Code scan confirmed zero `innerHTML`, `outerHTML`, `document.write`, `eval`, or `new Function` sinks in `src/`, `worker/`, or `index.html`.
- **Worker origin validation (`worker/signaling.js`):** Optional `ALLOWED_ORIGINS` allow-list rejects WebSocket upgrades from unlisted origins with HTTP `403`.
- **WebSocket message validation:** Room IDs, peer IDs, JSON syntax, signal subtypes (`offer`, `answer`, `ice-candidate`), and SDP/ICE payload shapes are strictly validated before relay.
- **Rate limits & size restrictions:** Signaling payloads are capped at `64 KB`; per-socket sliding-window rate limits cap bursts to `40` messages per `5s`; rooms cap concurrent peers at `24`.
- **Sender anti-spoofing:** The Worker stamps the server-verified `fromId` on relayed SDP/ICE messages; WebRTC DataChannel handlers drop messages whose `senderId` mismatches the peer channel ID.
- **Protocol hardening (`src/collaboration/message-protocol.js`):** Decoded Yjs payloads are capped at `1 MB`, reassembled chunk transfers at `2 MB`, pending transfers expire after `15s`, and duplicate `msgId`s are dropped.
- **Object & import/export validation (`src/utils/validation.js`, `src/canvas/exporter.js`):**
  - Import files capped at `5 MB` and `10,000` objects; duplicate IDs and unsupported schemas rejected.
  - Imported objects pass through `sanitizeBoardObject()`, stripping unexpected extra fields.
  - Bounds enforced for `pen` points (`<= 20,000`), `text` length (`<= 10,000` chars), `opacity` (`0..1`), `fontSize` (`6..200`), and color strings.
  - PNG export dimensions are clamped to `8192 px` per side to prevent memory exhaustion from extreme coordinates.
- **Dependency audit:** `bun audit` reported **0 vulnerabilities across 234 packages**.
- **Hardened Content Security Policy (`index.html`):**
  - `default-src 'self'`, `script-src 'self'`, `style-src 'self'` (no `'unsafe-inline'`), `img-src 'self'` (SVG mark un-inlined via `vite.config.js` `assetsInlineLimit: 0`), `font-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`.
  - `connect-src` is pinned in production to `'self'` and the explicit signaling Worker origin (`wss://nym-board-signaling.nym-tech.workers.dev`, `https://nym-board-signaling.nym-tech.workers.dev`). Wildcard `*.workers.dev` and `localhost`/`127.0.0.1` entries are excluded from production HTML (local loopback origins are injected only by Vite during `vite dev`).
  - Inline HTML `style="..."` attributes and unnecessary dynamic `.style` mutations were replaced with CSS classes and allowlisted `data-*` selectors; inline text/sticky editor geometry uses strictly clamped numeric layout coordinates only.
- **HTTP Security Response Headers (`worker/signaling.js`, `vite.config.js`):**
  - All non-`101` Cloudflare Worker HTTP responses emit `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`, `Strict-Transport-Security`, `Cache-Control: no-store`, and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.
  - Local Vite dev/preview servers emit matching security headers via `vite.config.js`.
  - **GitHub Pages Limitation:** Static `*.github.io` hosting ignores custom `_headers` files and cannot attach custom HTTP response headers such as `frame-ancestors 'none'`, `X-Frame-Options: DENY`, or HTTP `Permissions-Policy`. Framing protection for the frontend requires fronting a custom domain with a Cloudflare/CDN edge proxy or Transform Rule.
- **No frontend secrets:** No API keys, private credentials, or static TURN passwords are embedded in client code or persisted in IndexedDB board records.

## Known Limitations (Not Implemented)

1. **GitHub Pages HTTP Header Limitation:** While `<meta http-equiv="Content-Security-Policy">` and `<meta name="referrer" content="no-referrer">` are enforced directly on GitHub Pages, `frame-ancestors` and `X-Frame-Options` require an HTTP response header proxy (not natively configurable on `*.github.io`).
2. **Application-layer End-to-End Encryption (E2EE):** Transport encryption is provided by TLS (`wss://`) for signaling and DTLS for WebRTC DataChannels, but application-layer E2EE is **not** implemented.
3. **P2P IP visibility:** Direct peer-to-peer WebRTC exposes peer IP addresses to other participants unless routed exclusively through a TURN relay.
4. **Cloudflare `workerd` local container constraint:** On CPUs lacking required V8/x86_64 instructions (`SIGILL`), `tests/runtime/cloudflare-do-runtime.mjs` must execute on standard x86_64 CI runners (`ubuntu-latest` in GitHub Actions).
