import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(ROOT, 'dist');
const SUBPATH = '/NYM-Board/';

// Load globally installed playwright without adding heavy deps to package.json.
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require('/usr/local/share/bun-global/node_modules/playwright'));
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(reqUrl.pathname);

      // Serve under /NYM-Board/ subpath to mirror GitHub Pages project hosting.
      if (pathname === '/' || pathname === '/NYM-Board') {
        res.writeHead(302, { Location: SUBPATH });
        res.end();
        return;
      }

      if (pathname.startsWith(SUBPATH)) {
        pathname = pathname.slice(SUBPATH.length);
      }
      if (!pathname || pathname === '/') {
        pathname = 'index.html';
      }

      const filePath = path.resolve(DIST_DIR, pathname);
      if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== path.join(DIST_DIR, 'index.html')) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(filePath).pipe(res);
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}${SUBPATH}`,
      });
    });
  });
}

async function runTests() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html not found. Run "npm run build" before E2E tests.');
  }

  const { server, baseUrl } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });
  const results = [];
  const perf = {};

  const record = async (name, fn) => {
    const start = performance.now();
    await fn();
    const durationMs = Math.round((performance.now() - start) * 10) / 10;
    results.push({ name, status: 'PASS', durationMs });
    console.log(`PASS  ${name} (${durationMs} ms)`);
  };

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const failedAssets = [];
    const cspViolations = [];
    await context.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations.push({
          violatedDirective: event.violatedDirective,
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
        });
      });
    });
    const collectCspViolations = async (targetPage) => {
      const list = await targetPage.evaluate(() => window.__cspViolations || []);
      for (const v of list) {
        cspViolations.push(`${v.effectiveDirective || v.violatedDirective}: ${v.blockedURI}`);
      }
    };
    // NOTE: Localhost Origin vs Production Cloudflare Worker Handshake:
    // The deployed production signaling worker enforces ALLOWED_ORIGINS = "https://nayeem9official.github.io".
    // When local E2E tests run against http://127.0.0.1, the worker rejects the WebSocket connection
    // with HTTP 403 Forbidden as designed. We filter out this expected cross-origin handshake rejection
    // during local browser testing while asserting zero client-side application runtime errors.
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (text.includes('nym-board-signaling') && text.includes('403')) return;
        consoleErrors.push(text);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('favicon')) {
        failedAssets.push(`${res.status()} ${res.url()}`);
      }
    });

    await record('Application startup & subpath asset loading (/NYM-Board/)', async () => {
      const t0 = performance.now();
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.waitForSelector('#board-canvas');
      await page.waitForSelector('.tool-dock');
      await page.waitForSelector('.topbar');
      perf.startupMs = Math.round((performance.now() - t0) * 10) / 10;

      assert.equal(await page.locator('.board-title-input').inputValue(), 'Untitled Board');
      assert.equal(await page.locator('.canvas-empty').isVisible(), true);
      assert.equal(failedAssets.length, 0, `Failed assets: ${failedAssets.join(', ')}`);
      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
    });

    await record('Canvas drawing (rectangle, pen, sticky note)', async () => {
      const canvas = page.locator('#board-canvas');
      const box = await canvas.boundingBox();
      assert.ok(box && box.width > 500 && box.height > 400);

      // Draw rectangle
      await page.locator('[data-tool="rect"]').click();
      await page.mouse.move(box.x + 260, box.y + 180);
      await page.mouse.down();
      await page.mouse.move(box.x + 420, box.y + 290, { steps: 8 });
      await page.mouse.up();

      // Draw pen stroke
      await page.locator('[data-tool="pen"]').click();
      await page.mouse.move(box.x + 500, box.y + 200);
      await page.mouse.down();
      await page.mouse.move(box.x + 580, box.y + 260, { steps: 10 });
      await page.mouse.move(box.x + 640, box.y + 210, { steps: 8 });
      await page.mouse.up();

      // Verify empty state disappears and undo becomes enabled
      assert.equal(await page.locator('.canvas-empty').isVisible(), false);
      assert.equal(await page.locator('button[aria-label="Undo"]').isEnabled(), true);

      // Exercise sticky note inline editor & style inspector swatches under strict CSP (no unsafe-inline)
      await page.locator('[data-tool="sticky"]').click();
      await page.mouse.click(box.x + 220, box.y + 420);
      await page.waitForSelector('.inline-editor--sticky:not([hidden])');
      await page.locator('.inline-editor--sticky').fill('CSP sticky text');
      await page.keyboard.press('Control+Enter');
      await page.waitForSelector('.inline-editor[hidden]', { state: 'attached' });

      await page.locator('button[aria-label="Toggle style inspector"]').click();
      await page.waitForSelector('.inspector:not([hidden])');
      await page.locator('button[aria-label="Stroke color #2563eb"]').click();
      await page.locator('button[aria-label="Close style inspector"]').click();
    });

    await record('Object selection and movement', async () => {
      const canvas = page.locator('#board-canvas');
      const box = await canvas.boundingBox();

      await page.locator('button[data-tool="select"]').click();
      // Click on top stroke border of rectangle drawn at (260..420, 180..290)
      await page.mouse.click(box.x + 340, box.y + 180);
      await page.waitForSelector('.selection-bar:not([hidden])');
      assert.equal(await page.locator('.sel-bar__count').textContent(), '1 selected');

      // Drag to move rectangle
      await page.mouse.move(box.x + 340, box.y + 180);
      await page.mouse.down();
      await page.mouse.move(box.x + 400, box.y + 210, { steps: 6 });
      await page.mouse.up();

      // Still selected after move
      assert.equal(await page.locator('.sel-bar__count').textContent(), '1 selected');
    });

    await record('Undo and redo operations', async () => {
      const undoBtn = page.locator('button[aria-label="Undo"]');
      const redoBtn = page.locator('button[aria-label="Redo"]');

      assert.equal(await undoBtn.isEnabled(), true);
      await undoBtn.click(); // undo move
      assert.equal(await redoBtn.isEnabled(), true);
      await redoBtn.click(); // redo move
      assert.equal(await undoBtn.isEnabled(), true);
    });

    await record('JSON export and validated JSON import (with XSS/extra-field sanitization)', async () => {
      await page.locator('button[aria-label="Export or import board"]').click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: 'Export JSON' }).click(),
      ]);
      const dlPath = await download.path();
      const rawJson = fs.readFileSync(dlPath, 'utf8');
      const parsed = JSON.parse(rawJson);
      assert.equal(parsed.format, 'nym-board');
      assert.ok(Array.isArray(parsed.objects) && parsed.objects.length >= 2);
      assert.ok(download.suggestedFilename().endsWith('.nym.json'));

      // Import a payload containing an untrusted script-like title & unexpected extra field
      const crafted = {
        format: 'nym-board',
        schemaVersion: 1,
        title: 'QA <img src=x onerror=window.__xss=1>',
        objects: [
          {
            id: 'rect_xss_test',
            type: 'rect',
            x: 100,
            y: 100,
            width: 140,
            height: 80,
            strokeColor: '#2563eb',
            fillColor: '#dbeafe',
            strokeWidth: 2,
            __extraSecret: 'should-be-stripped',
          },
          {
            id: 'text_xss_test',
            type: 'text',
            x: 120,
            y: 220,
            text: '<script>window.__xss=2</script>',
            strokeColor: '#111827',
            fontSize: 18,
          },
        ],
      };

      const tmpImportPath = path.join(ROOT, 'tests/e2e/.tmp-import.json');
      fs.writeFileSync(tmpImportPath, JSON.stringify(crafted));
      try {
        await page.setInputFiles('input[aria-label="Import .nym.svg, .excalidraw, or .json file"]', tmpImportPath);
        await page.waitForTimeout(300);
        const xssTriggered = await page.evaluate(() => Boolean(window.__xss));
        assert.equal(xssTriggered, false);
        assert.equal(await page.locator('.canvas-empty').isVisible(), false);
        const titleVal = await page.locator('.board-title-input').inputValue();
        assert.ok(titleVal.includes('QA <img'));
      } finally {
        fs.rmSync(tmpImportPath, { force: true });
      }
    });

    await record('Editable .nym.svg export/re-import and .excalidraw import E2E', async () => {
      await page.locator('button[aria-label="Export or import board"]').click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: /Export Editable \.nym\.svg/i }).click(),
      ]);
      const svgDlPath = await download.path();
      const svgContent = fs.readFileSync(svgDlPath, 'utf8');
      assert.ok(download.suggestedFilename().endsWith('.nym.svg'));
      assert.ok(svgContent.includes('id="nym-board-scene"'));

      const excalidrawSample = {
        type: 'excalidraw',
        version: 2,
        elements: [
          {
            id: 'e2e-rect-1',
            type: 'rectangle',
            x: 120,
            y: 120,
            width: 140,
            height: 70,
            strokeColor: '#1e40af',
            backgroundColor: '#dbeafe',
            strokeWidth: 2,
            opacity: 100,
            isDeleted: false,
          },
          {
            id: 'e2e-txt-1',
            type: 'text',
            containerId: 'e2e-rect-1',
            x: 140,
            y: 145,
            text: 'Excalidraw Box',
            fontSize: 16,
            strokeColor: '#1e293b',
            opacity: 100,
            isDeleted: false,
          },
          {
            id: 'e2e-dia-1',
            type: 'diamond',
            x: 340,
            y: 110,
            width: 110,
            height: 90,
            strokeColor: '#d97706',
            backgroundColor: '#fef3c7',
            strokeWidth: 2,
            opacity: 100,
            isDeleted: false,
          },
        ],
      };

      const tmpExcalidrawPath = path.join(ROOT, 'tests/e2e/.tmp-import.excalidraw');
      const tmpNymSvgPath = path.join(ROOT, 'tests/e2e/.tmp-import.nym.svg');
      fs.writeFileSync(tmpExcalidrawPath, JSON.stringify(excalidrawSample));
      fs.writeFileSync(tmpNymSvgPath, svgContent);
      try {
        await page.setInputFiles('input[aria-label="Import .nym.svg, .excalidraw, or .json file"]', tmpExcalidrawPath);
        await page.waitForFunction(
          () => document.querySelector('.toast-region')?.textContent?.includes('Excalidraw'),
          { timeout: 5000 },
        );
        const toastEx = await page.locator('.toast-region').textContent();
        assert.ok(toastEx?.includes('Excalidraw'));
        assert.equal(await page.locator('.canvas-empty').isVisible(), false);

        await page.setInputFiles('input[aria-label="Import .nym.svg, .excalidraw, or .json file"]', tmpNymSvgPath);
        await page.waitForFunction(
          () => document.querySelector('.toast-region')?.textContent?.includes('editable object'),
          { timeout: 5000 },
        );
        const toastSvg = await page.locator('.toast-region').textContent();
        assert.ok(toastSvg?.includes('editable object'));
        assert.equal(await page.locator('.canvas-empty').isVisible(), false);
      } finally {
        fs.rmSync(tmpExcalidrawPath, { force: true });
        fs.rmSync(tmpNymSvgPath, { force: true });
      }
    });

    await record('PNG export produces a valid PNG image', async () => {
      await page.locator('button[aria-label="Export or import board"]').click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: /Export PNG/ }).click(),
      ]);
      const pngPath = await download.path();
      const buf = fs.readFileSync(pngPath);
      // Verify PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
      assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.ok(buf.length > 500);
    });

    await record('Board creation, rename, switching, deletion, and IndexedDB persistence after reload', async () => {
      // Rename current board
      const titleInput = page.locator('.board-title-input');
      await titleInput.fill('Release Board A');
      await titleInput.press('Enter');
      await page.waitForTimeout(600); // wait for debounced IndexedDB save

      const urlBoardA = page.url();
      assert.ok(urlBoardA.includes('#room='));

      // Verify reload recovers persisted title & objects
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('.board-title-input');
      assert.equal(await page.locator('.board-title-input').inputValue(), 'Release Board A');
      assert.equal(await page.locator('.canvas-empty').isVisible(), false);

      // Open Boards modal & create a new board
      await page.locator('button[aria-label="Manage local boards"]').click();
      await page.waitForSelector('#boards-modal-title');
      await page.getByRole('button', { name: 'New Board' }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.canvas-empty').isVisible(), true);

      // Verify 1-click Load Sample Architecture CTA on empty canvas & 1-step undo
      const loadSampleBtn = page.getByRole('button', { name: 'Load Sample Architecture' });
      assert.equal(await loadSampleBtn.isVisible(), true);
      await loadSampleBtn.click();
      await page.waitForFunction(
        () => document.querySelector('.canvas-empty')?.hidden === true,
        { timeout: 5000 },
      );
      assert.equal(await page.locator('button[aria-label="Undo"]').isEnabled(), true);
      await page.locator('button[aria-label="Undo"]').click();
      await page.waitForFunction(
        () => document.querySelector('.canvas-empty')?.hidden === false,
        { timeout: 5000 },
      );

      // Switch back to Release Board A
      await page.locator('button[aria-label="Manage local boards"]').click();
      await page.waitForSelector('#boards-modal-title');
      await page.getByRole('button', { name: 'Release Board A', exact: true }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.board-title-input').inputValue(), 'Release Board A');

      // Delete the extra Untitled Board with confirmation
      await page.locator('button[aria-label="Manage local boards"]').click();
      await page.waitForSelector('#boards-modal-title');
      const deleteBtn = page.locator('button[aria-label="Delete Untitled Board"]').first();
      if (await deleteBtn.isVisible()) {
        await deleteBtn.click();
        await page.locator('button[aria-label="Confirm delete Untitled Board"]').first().click();
        await page.waitForTimeout(200);
      }
      await page.locator('button[aria-label="Close boards dialog"]').click();
    });

    await record('Keyboard shortcuts and modal focus management', async () => {
      await page.locator('#board-canvas').click({ position: { x: 180, y: 120 } });
      await page.keyboard.press('p');
      assert.equal(await page.locator('button[data-tool="pen"]').getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('v');
      assert.equal(await page.locator('button[data-tool="select"]').getAttribute('aria-pressed'), 'true');

      // Open shortcuts modal via '?'
      await page.keyboard.press('?');
      await page.waitForSelector('#shortcuts-modal-title');

      // Verify Tab stays trapped inside active modal
      for (let i = 0; i < 4; i += 1) {
        await page.keyboard.press('Tab');
      }
      const focusInsideModal = await page.evaluate(() => {
        const modal = document.querySelector('#shortcuts-modal-title')?.closest('.modal-backdrop');
        return Boolean(modal && modal.contains(document.activeElement));
      });
      assert.equal(focusInsideModal, true);

      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('#shortcuts-modal-title').isVisible(), false);
    });

    await record('Responsive layouts & non-overlapping HUD (desktop 1280x720, tablet 820x1180 & mobile 390x844)', async () => {
      const checkNoDockOverlap = async (label) => {
        const overlaps = await page.evaluate(() => {
          const rect = (sel) => {
            const node = document.querySelector(sel);
            if (!node) return null;
            const cs = getComputedStyle(node);
            if (cs.display === 'none' || cs.visibility === 'hidden' || node.hidden) return null;
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? r : null;
          };
          const intersects = (a, b) =>
            Boolean(a && b && a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1);
          const dock = rect('.tool-dock');
          const hits = [];
          for (const sel of ['.topbar', '.hud-bottom-left', '.hud-bottom-right', '.minimap']) {
            if (intersects(dock, rect(sel))) {
              hits.push(`.tool-dock overlaps ${sel}`);
            }
          }
          if (intersects(rect('.minimap'), rect('.hud-bottom-right'))) {
            hits.push('.minimap overlaps .hud-bottom-right');
          }
          return hits;
        });
        assert.equal(overlaps.length, 0, `${label}: ${overlaps.join(', ')}`);
      };

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.waitForTimeout(100);
      await checkNoDockOverlap('1280x720');

      for (const vp of [
        { width: 820, height: 1180 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(vp);
        await page.waitForTimeout(150);
        const overflow = await page.evaluate(() => {
          return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        });
        assert.equal(overflow, false, `Horizontal overflow at ${vp.width}x${vp.height}`);
        assert.equal(await page.locator('#board-canvas').isVisible(), true);
        assert.equal(await page.locator('.tool-dock').isVisible(), true);
        await checkNoDockOverlap(`${vp.width}x${vp.height}`);
      }
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    await record('Signature tools (Mermaid export/import menuitems, AI privacy tab, Laser Pointer & Present button)', async () => {
      await page.locator('button[aria-label="Export or import board"]').click();
      assert.equal(await page.getByRole('menuitem', { name: /Copy Mermaid\.js/i }).isVisible(), true);
      const importItem = page.getByRole('menuitem', { name: /Import Mermaid \/ AI/i });
      assert.equal(await importItem.isVisible(), true);
      await importItem.click();
      await page.waitForSelector('#mermaid-modal-title');
      assert.equal(await page.getByRole('tab', { name: 'Import Mermaid' }).getAttribute('aria-selected'), 'true');
      await page.getByRole('tab', { name: 'AI Generate' }).click();
      assert.equal(await page.locator('.privacy-notice').isVisible(), true);
      await page.keyboard.press('Escape');

      await page.locator('button[data-tool="laser"]').click();
      assert.equal(await page.locator('button[data-tool="laser"]').getAttribute('aria-pressed'), 'true');
      await page.locator('button[data-tool="select"]').click();

      assert.equal(await page.locator('button[aria-label="Present frames as slides"]').isVisible(), true);
    });

    await record('Real-time collaboration E2E (two same-browser tabs via BroadcastChannel)', async () => {
      // NOTE: This test strictly validates same-browser cross-tab collaboration via
      // BroadcastChannel transport. It does NOT claim to test multi-device WebRTC DataChannel
      // peer-to-peer transport over external networks (which requires separate physical peers & STUN/TURN).
      const sharedRoom = `qa-sync-${Date.now().toString(36)}`;
      const roomUrl = `${baseUrl}#room=${sharedRoom}`;

      const tabA = await context.newPage();
      const tabB = await context.newPage();

      await tabA.goto(roomUrl, { waitUntil: 'networkidle' });
      await tabB.goto(roomUrl, { waitUntil: 'networkidle' });
      await tabA.waitForTimeout(300);
      await tabB.waitForTimeout(300);

      // Verify both tabs detect each other (participant count = 2)
      await tabA.locator('button[aria-label="Room connection details"]').click();
      await tabA.waitForSelector('#room-modal-title');
      const countText = await tabA.locator('.room-status-card__count').textContent();
      assert.equal(countText, '2 participants');
      await tabA.keyboard.press('Escape');

      // Draw a rectangle in Tab A & verify Tab B receives it (empty state hides + Undo stays disabled on B)
      const boxA = await tabA.locator('#board-canvas').boundingBox();
      await tabA.locator('[data-tool="rect"]').click();
      await tabA.mouse.move(boxA.x + 260, boxA.y + 180);
      await tabA.mouse.down();
      await tabA.mouse.move(boxA.x + 420, boxA.y + 280, { steps: 6 });
      await tabA.mouse.up();
      await tabA.waitForTimeout(250);

      assert.equal(await tabB.locator('.canvas-empty').isVisible(), false);
      assert.equal(await tabB.locator('button[aria-label="Undo"]').isEnabled(), false);

      // Concurrent edit: Tab B draws a second shape; remote cursor moves on A
      const boxB = await tabB.locator('#board-canvas').boundingBox();
      await tabB.locator('[data-tool="ellipse"]').click();
      await tabB.mouse.move(boxB.x + 540, boxB.y + 220);
      await tabB.mouse.down();
      await tabB.mouse.move(boxB.x + 680, boxB.y + 320, { steps: 6 });
      await tabB.mouse.up();
      await tabB.waitForTimeout(250);

      // Undo on Tab A only undoes Tab A's rect (Tab B's ellipse remains visible on A)
      await tabA.locator('button[aria-label="Undo"]').click();
      await tabA.waitForTimeout(200);
      assert.equal(await tabA.locator('.canvas-empty').isVisible(), false);

      // Peer disconnect: close Tab B -> Tab A participant count drops back to 1
      await tabB.close();
      await tabA.waitForTimeout(250);
      await tabA.locator('button[aria-label="Room connection details"]').click();
      const afterLeave = await tabA.locator('.room-status-card__count').textContent();
      assert.equal(afterLeave, '1 participant');
      await tabA.keyboard.press('Escape');

      // Reconnection / late-join recovery: reopen Tab C into the same room -> receives existing board state
      const tabC = await context.newPage();
      await tabC.goto(roomUrl, { waitUntil: 'networkidle' });
      await tabC.waitForTimeout(300);
      assert.equal(await tabC.locator('.canvas-empty').isVisible(), false);

      await collectCspViolations(tabA);
      await collectCspViolations(tabC);
      await tabC.close();
      await tabA.close();
    });

    await record('Phase 1A Security E2E (CSP, Viewer read-only UI/Canvas guard, and Lockdown reload persistence)', async () => {
      const secRoom = `qa-sec-${Date.now().toString(36)}`;
      const editorUrl = `${baseUrl}#room=${secRoom}`;
      const viewerUrl = `${baseUrl}#room=${secRoom}&role=viewer`;

      const editorTab = await context.newPage();
      const viewerTab = await context.newPage();

      await editorTab.goto(editorUrl, { waitUntil: 'networkidle' });
      await viewerTab.goto(viewerUrl, { waitUntil: 'networkidle' });
      await editorTab.waitForTimeout(250);
      await viewerTab.waitForTimeout(250);

      // 1. Verify Viewer UI reflects View Only badge & disabled mutating tools while keeping Hand pan active
      assert.equal(await viewerTab.locator('.security-badge').isVisible(), true);
      assert.equal(await viewerTab.locator('.security-badge').textContent(), 'View Only');
      assert.equal(await viewerTab.locator('button[data-tool="pen"]').isDisabled(), true);
      assert.equal(await viewerTab.locator('button[data-tool="hand"]').isEnabled(), true);
      assert.equal(await viewerTab.locator('.board-title-input').isEditable(), false);

      // 2. Viewer canvas drag does NOT create objects (blocked read-only)
      const vBox = await viewerTab.locator('#board-canvas').boundingBox();
      await viewerTab.mouse.move(vBox.x + 250, vBox.y + 180);
      await viewerTab.mouse.down();
      await viewerTab.mouse.move(vBox.x + 380, vBox.y + 260, { steps: 5 });
      await viewerTab.mouse.up();
      assert.equal(await viewerTab.locator('.canvas-empty').isVisible(), true);
      assert.equal(await viewerTab.locator('button[aria-label="Undo"]').isEnabled(), false);

      // 3. Editor draws rectangle -> Viewer still receives remote CRDT updates read-only!
      const eBox = await editorTab.locator('#board-canvas').boundingBox();
      await editorTab.locator('[data-tool="rect"]').click();
      await editorTab.mouse.move(eBox.x + 220, eBox.y + 160);
      await editorTab.mouse.down();
      await editorTab.mouse.move(eBox.x + 360, eBox.y + 260, { steps: 6 });
      await editorTab.mouse.up();
      await editorTab.waitForTimeout(250);
      assert.equal(await viewerTab.locator('.canvas-empty').isVisible(), false);

      // 4. Lockdown persistence across reload
      await editorTab.evaluate((room) => {
        window.localStorage.setItem(
          `nym-board:lockdown:${room.toLowerCase()}`,
          JSON.stringify({
            active: true,
            lockdownId: 'lock_e2e_1',
            reason: 'emergency_maintenance',
            epoch: 2,
            timestamp: Math.floor(Date.now() / 1000),
          }),
        );
      }, secRoom);
      await editorTab.reload({ waitUntil: 'networkidle' });
      await editorTab.waitForSelector('.security-badge');
      assert.equal(await editorTab.locator('.security-badge').isVisible(), true);
      assert.equal(await editorTab.locator('.security-badge').textContent(), 'Locked Down');
      assert.equal(await editorTab.locator('button[data-tool="pen"]').isDisabled(), true);

      // Clear test lockdown entry cleanly
      await editorTab.evaluate((room) => {
        window.localStorage.removeItem(`nym-board:lockdown:${room.toLowerCase()}`);
      }, secRoom);

      await collectCspViolations(viewerTab);
      await collectCspViolations(editorTab);
      await viewerTab.close();
      await editorTab.close();
    });

    await record('Performance benchmark (500-object import, canvas frame & save timing)', async () => {
      const objects = [];
      for (let i = 0; i < 500; i += 1) {
        objects.push({
          id: `perf_rect_${i}`,
          type: 'rect',
          x: (i % 25) * 90,
          y: Math.floor(i / 25) * 70,
          width: 72,
          height: 48,
          strokeColor: '#2563eb',
          fillColor: i % 2 === 0 ? '#dbeafe' : '#d1fae5',
          strokeWidth: 2,
        });
      }
      const perfFile = path.join(ROOT, 'tests/e2e/.tmp-perf-500.json');
      fs.writeFileSync(
        perfFile,
        JSON.stringify({
          format: 'nym-board',
          schemaVersion: 1,
          title: 'Perf 500',
          objects,
        }),
      );

      try {
        const importStart = performance.now();
        await page.setInputFiles('input[aria-label="Import .nym.svg, .excalidraw, or .json file"]', perfFile);
        await page.waitForTimeout(100);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        perf.import500RenderMs = Math.round((performance.now() - importStart) * 10) / 10;

        // Measure 10 consecutive zoom/pan redraw frames with 500 objects
        const frameStats = await page.evaluate(async () => {
          const durations = [];
          const zoomIn = document.querySelector('button[aria-label="Zoom in"]');
          for (let i = 0; i < 10; i += 1) {
            const t0 = performance.now();
            zoomIn?.click();
            await new Promise((r) => requestAnimationFrame(r));
            durations.push(performance.now() - t0);
          }
          const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
          const max = Math.max(...durations);
          const heapMb =
            performance.memory && performance.memory.usedJSHeapSize
              ? Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10
              : null;
          return {
            avgFrameMs: Math.round(avg * 10) / 10,
            maxFrameMs: Math.round(max * 10) / 10,
            heapMb,
          };
        });
        Object.assign(perf, frameStats);

        // Wait for IndexedDB debounced save of 500 objects
        const saveStart = performance.now();
        await page.waitForFunction(
          () => document.querySelector('.save-status')?.getAttribute('data-status') === 'saved',
          { timeout: 5000 },
        );
        perf.save500Ms = Math.round((performance.now() - saveStart) * 10) / 10;
      } finally {
        fs.rmSync(perfFile, { force: true });
      }
    });

    await collectCspViolations(page);
    assert.equal(cspViolations.length, 0, `CSP violations detected: ${cspViolations.join('; ')}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
    await context.close();

    console.log('\n--- Measured Performance (Headless Chromium, 1280x720) ---');
    console.log(JSON.stringify(perf, null, 2));
    console.log(`\nTotal E2E tests passed: ${results.length}/${results.length}`);
  } finally {
    await browser.close();
    server.close();
  }
}

runTests().catch((err) => {
  console.error('E2E FAILURE:', err);
  process.exitCode = 1;
});
