# NYM Board v1.0.0 — Cross-Device Real-Time Collaboration Test Plan

> **Important Status:** **NOT YET EXECUTED.** Every test row below requires a **live deployed Cloudflare Worker** and **two separate physical devices**. Same-browser `BroadcastChannel` E2E tests do **not** satisfy this plan.

---

## 1. Test Environment Matrix

Prepare before starting:
- **Live Frontend URL:** `https://nayeem9official.github.io/NYM-Board/` (built with `VITE_SIGNALING_URL`)
- **Live Signaling Worker:** `wss://<worker-host>` with `ALLOWED_ORIGINS` enabled
- **Device A:** Desktop/Laptop (Chromium; repeat key checks on Firefox and Safari/WebKit)
- **Device B:** Separate Phone, Tablet, or Second Laptop (different OS/browser profile)
- **Fresh Room ID:** e.g. `#room=qa-cross-device-01` (verify both devices open the exact same hash URL)
- **Diagnostics:** Desktop `chrome://webrtc-internals` (Chromium) or `about:webrtc` (Firefox), DevTools Network (`WS` tab), and `npx wrangler tail`

### Required Network Scenarios
1. **Scenario 1 — Same Wi-Fi (LAN / STUN):** Device A and Device B on the same Wi-Fi network.
2. **Scenario 2 — Split Networks (NAT Traversal / TURN):** Device A on home/office Wi-Fi; Device B on mobile cellular hotspot (4G/5G) with Wi-Fi disabled.
3. **Scenario 3 — Restricted Network (Optional / Enterprise):** One device behind a VPN, campus Wi-Fi, or symmetric NAT firewall (expected to require authenticated TURN relay).

---

## 2. Two-Device Real-Time Collaboration Checklist

Mark each item **PASS**, **FAIL**, or **BLOCKED** after live testing, and record date, browser version, network scenario, and notes.

| # | Test Case | Steps | Expected Result | Status | Notes |
|---|---|---|---|---|---|
| 1 | Worker connection & origin check | Open live URL on Device A & Device B | DevTools shows `wss://<worker-host>/ws?...` returning HTTP `101`; Room badge leaves `Cross-tab only` and shows `Room ready` / `Connected (2)` / `WebRTC live (2)` | Pending Live Deployment | |
| 2 | Direct vs. TURN ICE negotiation | Open `chrome://webrtc-internals` on Device A after Device B joins | Selected candidate pair reaches `succeeded` / `connected` within `12s`; note `host`/`srflx` (direct/STUN) vs. `relay` (TURN) | Pending Live Deployment | |
| 3 | Device A → Device B drawing sync | On A, draw a freehand stroke, rectangle, and sticky note with text | All three appear on B in near real time with matching color, size, position, and text | Pending Live Deployment | |
| 4 | Device B → Device A drawing sync | On B, draw an ellipse, arrow, and text label | All three appear on A cleanly; no clock-gap stall or missing objects | Pending Live Deployment | |
| 5 | Concurrent editing (different objects) | Simultaneously draw on A and B for 10 seconds | Both devices converge to the exact same object count and visual state | Pending Live Deployment | |
| 6 | Concurrent editing (same object) | Both devices simultaneously drag/resize or edit the same sticky note | No crash, no duplicate IDs, CRDT converges cleanly on both devices | Pending Live Deployment | |
| 7 | Remote cursors & presence | Move pointer/touch on A; observe B (and vice versa) | Participant count updates; remote cursor dot/name moves smoothly with valid color | Pending Live Deployment | |
| 8 | Undo/redo isolation | A draws Obj1, B draws Obj2; A presses Undo (`Ctrl/Cmd+Z`) | Only A's Obj1 is removed on both devices; B's Obj2 remains untouched | Pending Live Deployment | |
| 9 | Reload & IndexedDB recovery | Reload Device B's tab (`F5` / pull-to-refresh) | B restores local board from IndexedDB, reconnects to Worker/WebRTC, and catches up any edits A made during reload | Pending Live Deployment | |
| 10 | Temporary network drop & recovery | Put Device B in Airplane Mode for 15s while A draws Obj3; turn Airplane Mode off | B shows reconnecting/offline cleanly; once online, B reconnects and receives Obj3 automatically | Pending Live Deployment | |
| 11 | Clean peer departure | Close Device B's tab | Device A removes B's remote cursor/presence promptly; A continues editing without errors | Pending Live Deployment | |
| 12 | Late joiner state catch-up | Open the `#room=` link on a fresh Device C (or incognito profile) | C receives full existing board state via Yjs `sync-step-1`/`sync-step-2` handshake | Pending Live Deployment | |
| 13 | Split-network cellular test (Scenario 2) | Device A on Wi-Fi, Device B on 4G/5G hotspot | Repeat tests 1–4 and 10; document whether connection succeeds with STUN alone or requires TURN | Pending Live Deployment | |
| 14 | Cross-tab fallback sanity | Clear signaling URL (if no build-time URL) and open two tabs on Device A | Tabs sync via `BroadcastChannel`; UI clearly indicates `Cross-tab` (not `WebRTC live`) | Pending Live Deployment | |
| 15 | Export/Import fidelity across devices | Export JSON on A, send file to B, import on B in a new board | Imported board renders identically; invalid/oversized JSON files are rejected | Pending Live Deployment | |
| 16 | Security & origin enforcement check | Attempt `/ws` connection from an unlisted origin via CLI/browser | Worker rejects with HTTP `403`; no secrets or static TURN passwords visible in DevTools Sources | Pending Live Deployment | |
| 17 | Mobile touch usability | Pan (two-finger/pan tool), pinch/zoom, draw, select, open modals on phone | Controls remain reachable without horizontal overflow; no accidental drawing when tapping toolbar | Pending Live Deployment | |

---

## 3. Browser Compatibility Checklist (Manual Verification Needed)

Automated E2E tests ran on **Chromium only**. Verify manually before announcing multi-browser support:

| Browser | Platform | Canvas / Pointer | IndexedDB Reload | JSON/PNG Download | WebRTC DataChannel | Status |
|---|---|---|---|---|---|---|
| Chrome / Edge (Chromium) | Desktop | Local E2E verified | Local E2E verified | Local E2E verified | **Pending live test** | Partial |
| Chrome | Android | **Untested** | **Untested** | **Untested** | **Untested** | Pending |
| Firefox | Desktop / Android | **Untested** | **Untested** | **Untested** | **Untested** | Pending |
| Safari (WebKit) | macOS / iOS | **Untested** | **Untested** | **Untested** | **Untested** | Pending |

---

## 4. Test Sign-Off Record
- **Date:** `YYYY-MM-DD`
- **Tester(s):**
- **Frontend URL & Commit SHA:**
- **Worker URL & Version ID:**
- **TURN Provider Active?:** `Yes (ephemeral) / No (STUN only)`
- **Observed Latency / Issues:**
- **Go / No-Go Decision:** `Pending`
