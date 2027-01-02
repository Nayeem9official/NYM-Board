import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  isValidAesKeyBase64Url,
  generateRoomE2eeKeyString,
  bytesToBase64Url,
} from '../../src/utils/crypto.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import {
  buildSignedInviteLink,
  parseInviteInput,
} from '../../src/networking/room-api-client.js';
import { buildSignalingWebSocketUrl } from '../../src/networking/signaling-config.js';
import { OBJECT_TYPES, createBoardObject } from '../../src/objects/document-schema.js';
import { validateBoardObject, sanitizeBoardObject } from '../../src/utils/validation.js';
import { computeSmartAlignmentGuides, getObjectBounds } from '../../src/objects/object-geometry.js';
import { computeMinimapTransform } from '../../src/canvas/minimap-renderer.js';
import { exportDocumentToSvg } from '../../src/canvas/exporter.js';
import { AppState } from '../../src/app/app-state.js';
import { TOOLS, TOOL_DEFINITIONS } from '../../src/tools/tool-constants.js';

const ROOT = process.cwd();

describe('Part 4 — Zero-Knowledge AES-GCM 256-bit E2EE', () => {
  it('generates and validates 32-byte base64url AES-256 keys', async () => {
    const key = await generateRoomE2eeKeyString();
    expect(isValidAesKeyBase64Url(key)).toBe(true);
    expect(isValidAesKeyBase64Url('')).toBe(false);
    expect(isValidAesKeyBase64Url('not-a-valid-key')).toBe(false);
    // 16 bytes (128-bit) must be rejected
    expect(isValidAesKeyBase64Url(bytesToBase64Url(new Uint8Array(16)))).toBe(false);
  });

  it('encrypts and decrypts Yjs state between two isolated DocStores', async () => {
    const roomKey = await generateRoomE2eeKeyString();
    const storeA = new DocStore('e2ee-test-room');
    const storeB = new DocStore('e2ee-test-room');

    await storeA.setEncryptionKey(roomKey);
    await storeB.setEncryptionKey(roomKey);
    expect(storeA.isEncrypted()).toBe(true);
    expect(storeB.isEncrypted()).toBe(true);

    const note = createBoardObject(OBJECT_TYPES.STICKY, {
      x: 40,
      y: 60,
      width: 220,
      height: 160,
      text: 'Top secret architectural plan',
      fillColor: '#fef3c7',
    });
    storeA.addObject(note);

    const encrypted = await storeA.encodeEncryptedState();
    expect(encrypted instanceof Uint8Array).toBe(true);
    // Ciphertext must not contain plaintext UTF-8 bytes
    const rawText = new TextDecoder().decode(encrypted);
    expect(rawText.includes('Top secret architectural plan')).toBe(false);

    await storeB.applyEncryptedUpdate(encrypted, 'remote');
    expect(storeB.getAllObjects().length).toBe(1);
    expect(storeB.getObject(note.id).text).toBe('Top secret architectural plan');

    storeA.destroy();
    storeB.destroy();
  });

  it('rejects wrong-key decryption and tampered ciphertext cleanly', async () => {
    const keyA = await generateRoomE2eeKeyString();
    const keyB = await generateRoomE2eeKeyString();
    const storeA = new DocStore('e2ee-reject-room');
    const storeB = new DocStore('e2ee-reject-room');
    const storeC = new DocStore('e2ee-reject-room');

    await storeA.setEncryptionKey(keyA);
    await storeB.setEncryptionKey(keyB);
    // storeC has no key at all

    storeA.addObject(createBoardObject(OBJECT_TYPES.RECT, { x: 10, y: 10, width: 100, height: 80 }));
    const encrypted = await storeA.encodeEncryptedState();

    await expect(storeB.applyEncryptedUpdate(encrypted)).rejects.toThrow();
    await expect(storeC.applyEncryptedUpdate(encrypted)).rejects.toThrow(/missing room E2EE key/i);

    // Tamper a single ciphertext byte
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 1] ^= 0xff;
    await storeC.setEncryptionKey(keyA);
    await expect(storeC.applyEncryptedUpdate(tampered)).rejects.toThrow();

    storeA.destroy();
    storeB.destroy();
    storeC.destroy();
  });

  it('keeps #k= strictly in the URL hash fragment and never in WebSocket signaling URLs', async () => {
    const key = await generateRoomE2eeKeyString();
    const sampleInvite = 'tok_abc1234567890xyz';
    const link = buildSignedInviteLink({
      origin: 'https://nayeem9official.github.io',
      pathname: '/NYM-Board/',
      roomId: 'secure-room-1',
      inviteToken: sampleInvite,
      e2eeKey: key,
    });
    const [basePart, hashPart] = link.split('#');
    expect(basePart).not.toContain(key);
    expect(hashPart).toContain(`k=${key}`);

    const parsed = parseInviteInput(link);
    expect(parsed.roomId).toBe('secure-room-1');
    expect(parsed.securityParams.invite).toBe(sampleInvite);
    expect(parsed.securityParams.k).toBeUndefined();
    expect(parsed.e2eeKey).toBe(key);

    const wsUrl = buildSignalingWebSocketUrl(
      'wss://nym-board-signaling.nym-tech.workers.dev/ws',
      'secure-room-1',
      'peer-123',
    );
    expect(wsUrl).not.toContain('#');
    expect(wsUrl).not.toContain('k=');
    expect(wsUrl).not.toContain(key);
  });
});

describe('Part 4 — Pro Productivity Tools (Frames, Smart Guides, Locking, Minimap)', () => {
  it('creates, validates, sanitizes, and exports Frame objects behind content in SVG', () => {
    const frame = createBoardObject(OBJECT_TYPES.FRAME, {
      x: 0,
      y: 0,
      width: 480,
      height: 320,
      label: 'Sprint 1',
    });
    expect(frame.type).toBe('frame');
    expect(validateBoardObject(frame).valid).toBe(true);

    const sanitized = sanitizeBoardObject({ ...frame, label: 'R'.repeat(150), locked: true, evil: 'nope' });
    expect(sanitized.label.length).toBe(120);
    expect(sanitized.locked).toBe(true);
    expect(sanitized.evil).toBeUndefined();

    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      x: 40,
      y: 60,
      width: 120,
      height: 80,
      fillColor: '#bfdbfe',
    });

    const store = new DocStore('frame-export-room');
    // Insert rect BEFORE frame intentionally to verify z-order sorting puts frames behind children
    store.addObject(rect);
    store.addObject(frame);

    const svg = exportDocumentToSvg(store, { background: 'grid' });
    const frameIndex = svg.indexOf('Sprint 1');
    const rectIndex = svg.indexOf('fill="#bfdbfe"');
    expect(frameIndex).toBeGreaterThan(-1);
    expect(rectIndex).toBeGreaterThan(-1);
    expect(frameIndex).toBeLessThan(rectIndex);

    store.destroy();
  });

  it('computes smart alignment snap offsets and guide lines', () => {
    const target = createBoardObject(OBJECT_TYPES.RECT, {
      x: 100,
      y: 100,
      width: 200,
      height: 100,
    });
    const moving = createBoardObject(OBJECT_TYPES.RECT, {
      x: 104, // 4px off target minX=100 (within 6px tolerance)
      y: 300,
      width: 120,
      height: 100,
    });

    const result = computeSmartAlignmentGuides(getObjectBounds(moving), [target], {
      tolerance: 6,
      excludeIds: new Set([moving.id]),
    });
    expect(result.dx).toBe(-4);
    expect(result.dy).toBe(0);
    expect(result.guides.some((g) => g.orientation === 'vertical' && g.pos === 100)).toBe(true);

    // Center Y alignment test (height 60 avoids edge tie with target minY=100)
    const movingCenter = createBoardObject(OBJECT_TYPES.RECT, {
      x: 400,
      y: 117, // cy=147 vs target cy=150 (delta +3)
      width: 100,
      height: 60,
    });
    const resultY = computeSmartAlignmentGuides(getObjectBounds(movingCenter), [target], {
      tolerance: 6,
      excludeIds: new Set([movingCenter.id]),
    });
    expect(resultY.dy).toBe(3);
    expect(resultY.guides.some((g) => g.orientation === 'horizontal' && g.pos === 150)).toBe(true);
  });

  it('maps world coordinates to minimap and back accurately', () => {
    const objects = [
      createBoardObject(OBJECT_TYPES.RECT, { x: -200, y: -150, width: 100, height: 100 }),
      createBoardObject(OBJECT_TYPES.RECT, { x: 600, y: 400, width: 200, height: 150 }),
    ];
    const viewBounds = { minX: 0, minY: 0, maxX: 800, maxY: 600 };
    const tf = computeMinimapTransform(objects, viewBounds, 200, 140, 10);

    const worldPt = { x: 325, y: 180 };
    const mapPt = tf.worldToMap(worldPt.x, worldPt.y);
    const roundTrip = tf.mapToWorld(mapPt.x, mapPt.y);
    expect(roundTrip.x).toBeCloseTo(worldPt.x, 5);
    expect(roundTrip.y).toBeCloseTo(worldPt.y, 5);
  });
});

describe('Part 4 — E2E Export Selector & Global PWA Compliance', () => {
  it('updates Playwright export selector to match the upgraded Export PNG menuitem', () => {
    const e2eSrc = fs.readFileSync(path.join(ROOT, 'tests/e2e/run-e2e.mjs'), 'utf8');
    expect(e2eSrc).not.toContain("{ name: 'Export as PNG' }");
    expect(e2eSrc).toMatch(/getByRole\('menuitem',\s*\{\s*name:\s*\/Export PNG\/\s*\}\)/);
  });

  it('ships a valid Web App Manifest with real PNG icons and separate maskable icon', () => {
    const manifestPath = path.join(ROOT, 'public/manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.name).toBe('NYM Board');
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.theme_color).toBe('#16191f');

    const any192 = manifest.icons.find((i) => i.sizes === '192x192' && i.purpose === 'any');
    const any512 = manifest.icons.find((i) => i.sizes === '512x512' && i.purpose === 'any');
    const maskable512 = manifest.icons.find((i) => i.sizes === '512x512' && i.purpose === 'maskable');
    expect(any192).toBeDefined();
    expect(any512).toBeDefined();
    expect(maskable512).toBeDefined();
    expect(any512.src).not.toBe(maskable512.src);

    const pngChecks = [
      { file: 'public/pwa-192x192.png', w: 192, h: 192 },
      { file: 'public/pwa-512x512.png', w: 512, h: 512 },
      { file: 'public/pwa-maskable-512x512.png', w: 512, h: 512 },
      { file: 'public/apple-touch-icon.png', w: 180, h: 180 },
    ];
    for (const check of pngChecks) {
      const buf = fs.readFileSync(path.join(ROOT, check.file));
      expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(buf.readUInt32BE(16)).toBe(check.w);
      expect(buf.readUInt32BE(20)).toBe(check.h);
    }
  });

  it('ships a CSP-safe Service Worker and links manifest + icons in index.html', () => {
    const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    expect(swSrc).toContain("'/api/'");
    expect(swSrc).toContain("'/ws'");
    expect(swSrc).not.toMatch(/\beval\s*\(/);
    expect(swSrc).not.toContain('innerHTML');
    expect(swSrc).not.toContain('.style.');

    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(html).toContain('rel="manifest" href="./manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png"');
    expect(html).toContain("style-src 'self'");
    expect(html).toContain("img-src 'self'");
    expect(html).not.toContain("'unsafe-inline'");
    expect(html).not.toContain("'unsafe-eval'");
  });

  it('auto-activates updated SW with skipWaiting, clients.claim, stale cache pruning, and controllerchange handling', async () => {
    const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    const listeners = {};
    const deletedCaches = [];
    const storedCaches = new Map([
      ['nym-board-shell-v1', new Set(['./old.js'])],
      ['nym-board-shell-old-build', new Set(['./stale.js'])],
      ['unrelated-app-cache', new Set(['./keep.js'])],
    ]);
    let skipWaitingCalled = 0;
    let clientsClaimCalled = 0;

    const mockCaches = {
      async open(name) {
        if (!storedCaches.has(name)) storedCaches.set(name, new Set());
        return {
          async addAll(urls) {
            for (const u of urls) storedCaches.get(name).add(u);
          },
          async put(req) {
            storedCaches.get(name).add(String(req));
          },
        };
      },
      async keys() {
        return Array.from(storedCaches.keys());
      },
      async delete(name) {
        deletedCaches.push(name);
        return storedCaches.delete(name);
      },
      async match() {
        return undefined;
      },
    };

    const mockSelf = {
      location: { origin: 'https://nym-board.pages.dev' },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting() {
        skipWaitingCalled += 1;
        return Promise.resolve();
      },
      clients: {
        claim() {
          clientsClaimCalled += 1;
          return Promise.resolve();
        },
      },
    };

    const fn = new Function('self', 'caches', 'fetch', swSrc);
    fn(mockSelf, mockCaches, () => Promise.resolve({ ok: true, type: 'basic', clone: () => ({}) }));

    const runWaitUntil = async (eventName, extra = {}) => {
      const promises = [];
      listeners[eventName]?.({
        ...extra,
        waitUntil(p) {
          promises.push(p);
        },
      });
      await Promise.all(promises);
    };

    await runWaitUntil('install');
    expect(skipWaitingCalled).toBe(1);

    await runWaitUntil('activate');
    expect(clientsClaimCalled).toBe(1);
    expect(deletedCaches.sort()).toEqual(['nym-board-shell-old-build', 'nym-board-shell-v1']);
    expect(storedCaches.has('unrelated-app-cache')).toBe(true);
    expect(storedCaches.has('nym-board-shell-v2')).toBe(true);

    // SKIP_WAITING message triggers skipWaiting defensively
    listeners.message?.({ data: { type: 'SKIP_WAITING' } });
    expect(skipWaitingCalled).toBe(2);

    // Verify fetch handler never intercepts sw.js itself
    let responded = false;
    listeners.fetch?.({
      request: { method: 'GET', mode: 'cors', url: 'https://nym-board.pages.dev/sw.js' },
      respondWith() {
        responded = true;
      },
    });
    expect(responded).toBe(false);

    // Verify main.js registers with updateViaCache: 'none' and cleans up controllerchange listener
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/app/main.js'), 'utf8');
    expect(mainSrc).toContain("updateViaCache: 'none'");
    expect(mainSrc).toContain("addEventListener('controllerchange'");
    expect(mainSrc).toContain("removeEventListener('controllerchange'");
  });

  it('bypasses /turn-credentials, registers synchronous waitUntil on SWR fetch, and returns 503 when offline and uncached', async () => {
    const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    const listeners = {};
    const cachedAssets = new Map([
      ['https://nym-board.pages.dev/assets/app.js', { ok: true, status: 200, cached: true }],
    ]);

    const mockCaches = {
      async open() {
        return {
          async addAll() {},
          async put() {
            throw new Error('QuotaExceededError');
          },
        };
      },
      async keys() {
        return [];
      },
      async delete() {
        return false;
      },
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        return cachedAssets.get(key);
      },
    };

    const mockSelf = {
      location: { origin: 'https://nym-board.pages.dev' },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
    };

    const offlineFetch = () => Promise.reject(new Error('Network offline'));
    const fn = new Function('self', 'caches', 'fetch', swSrc);
    fn(mockSelf, mockCaches, offlineFetch);

    // /turn-credentials must never be intercepted by SW
    let turnResponded = false;
    listeners.fetch?.({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'https://nym-board.pages.dev/turn-credentials',
      },
      waitUntil() {},
      respondWith() {
        turnResponded = true;
      },
    });
    expect(turnResponded).toBe(false);

    // Cached static asset returns cached response immediately and passes networkFetch to waitUntil synchronously
    let cachedWaitUntilCount = 0;
    let cachedResponsePromise = null;
    listeners.fetch?.({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'https://nym-board.pages.dev/assets/app.js',
      },
      waitUntil(p) {
        cachedWaitUntilCount += 1;
        expect(typeof p?.then).toBe('function');
      },
      respondWith(p) {
        cachedResponsePromise = p;
      },
    });
    expect(cachedWaitUntilCount).toBe(1);
    const cachedResult = await cachedResponsePromise;
    expect(cachedResult?.cached).toBe(true);

    // Uncached static asset when offline returns HTTP 503 Response (never undefined)
    let offlineAssetPromise = null;
    listeners.fetch?.({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'https://nym-board.pages.dev/assets/missing.js',
      },
      waitUntil() {},
      respondWith(p) {
        offlineAssetPromise = p;
      },
    });
    const offlineAssetRes = await offlineAssetPromise;
    expect(offlineAssetRes instanceof Response).toBe(true);
    expect(offlineAssetRes.status).toBe(503);

    // Uncached navigation request when offline returns HTTP 503 Response (never undefined)
    let offlineNavPromise = null;
    listeners.fetch?.({
      request: {
        method: 'GET',
        mode: 'navigate',
        url: 'https://nym-board.pages.dev/unknown-offline',
      },
      waitUntil() {},
      respondWith(p) {
        offlineNavPromise = p;
      },
    });
    const offlineNavRes = await offlineNavPromise;
    expect(offlineNavRes instanceof Response).toBe(true);
    expect(offlineNavRes.status).toBe(503);

    // Cache quota failure during put must not turn a healthy 200 response into 503
    const healthyListeners = {};
    const healthySelf = { ...mockSelf, addEventListener: (t, f) => { healthyListeners[t] = f; } };
    const healthyFetch = () =>
      Promise.resolve({ ok: true, status: 200, type: 'basic', clone: () => ({}) });
    fn(healthySelf, mockCaches, healthyFetch);
    let quotaResPromise = null;
    healthyListeners.fetch?.({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'https://nym-board.pages.dev/assets/fresh.js',
      },
      waitUntil() {},
      respondWith(p) {
        quotaResPromise = p;
      },
    });
    const quotaRes = await quotaResPromise;
    expect(quotaRes.status).toBe(200);
  });

  it('honors initial theme in AppState, lints public/sw.js, and matches Laser Pointer shortcut in README', () => {
    const darkState = new AppState({ roomId: 'room-dark', theme: 'dark' });
    expect(darkState.get('theme')).toBe('dark');

    const fallbackState = new AppState({ roomId: 'room-default', theme: 'invalid' });
    expect(fallbackState.get('theme')).toBe('light');

    const lintSrc = fs.readFileSync(path.join(ROOT, 'scripts/lint.mjs'), 'utf8');
    expect(lintSrc).toContain("'public/sw.js'");

    const laserTool = TOOL_DEFINITIONS.find((t) => t.id === TOOLS.LASER);
    expect(laserTool?.shortcut).toBe('K');
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    expect(readme).toContain(`Laser Pointer (\`${laserTool.shortcut}\`)`);
  });
});
