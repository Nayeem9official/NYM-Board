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
- **No frontend secrets:** No API keys, private credentials, or static TURN passwords are embedded in client code or persisted in IndexedDB board records.

## Known Limitations (Not Implemented)

1. **Room IDs are NOT authentication:** Shareable room IDs / invite links (`#room=<id>`) do not provide user authentication or server-side authorization. Anyone with a room ID can join the room and read or edit the board.
2. **No application-layer End-to-End Encryption (E2EE):** Transport encryption is provided by TLS (`wss://`) for signaling and DTLS for WebRTC DataChannels, but application-layer E2EE (password-derived or key-exchange encryption) is **not** implemented.
3. **No server-side CRDT moderation:** The signaling Worker relays opaque SDP/ICE messages only; schema validation runs on each receiving client.
4. **P2P IP visibility:** Direct peer-to-peer WebRTC exposes peer IP addresses to other participants unless routed exclusively through a TURN relay.
5. **Default open `ALLOWED_ORIGINS`:** If `ALLOWED_ORIGINS` is left unset in `worker/wrangler.toml`, WebSocket upgrades accept any origin (convenient for development; restrict in production).
