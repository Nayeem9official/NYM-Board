import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  exportDocumentToEditableSvg,
  parseAndValidateNymSvg,
} from '../../src/canvas/exporter.js';
import { imageCache } from '../../src/canvas/image-cache.js';
import { computeContextMenuPosition } from '../../src/ui/context-menu.js';
import { MinimapRenderer } from '../../src/canvas/minimap-renderer.js';

function createValidEditableSvg(docStore) {
  return exportDocumentToEditableSvg(docStore, { background: 'solid', theme: 'light' });
}

describe('Part 1 Deep Audit Regressions', () => {
  afterEach(() => {
    imageCache.clear();
    imageCache.setAssetStore(null);
    vi.unstubAllGlobals();
  });

  it('decodes content-addressed assetHash images from assetStore without self-deadlocking', async () => {
    const fakeBitmap = { width: 64, height: 64, close: vi.fn() };
    const createImageBitmapMock = vi.fn().mockResolvedValue(fakeBitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);

    const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const assetHash = 'a'.repeat(64);
    const getAsset = vi.fn().mockResolvedValue({
      hash: assetHash,
      mimeType: 'image/png',
      bytes: sampleBytes,
    });
    imageCache.setAssetStore({ getAsset });

    const imgObj = {
      id: 'img_asset_deadlock_test',
      type: 'image',
      x: 0,
      y: 0,
      width: 64,
      height: 64,
      mimeType: 'image/png',
      assetHash,
    };

    const result = await Promise.race([
      imageCache.ensureLoaded(imgObj),
      new Promise((_, reject) => setTimeout(() => reject(new Error('ensureLoaded deadlocked')), 250)),
    ]);

    expect(getAsset).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    expect(result).toBe(fakeBitmap);
    expect(imageCache.getBitmap(imgObj)).toBe(fakeBitmap);
  });

  it('falls back to inline imageData from assetStore miss without self-deadlocking', async () => {
    const fakeBitmap = { width: 1, height: 1, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(fakeBitmap));
    imageCache.setAssetStore({ getAsset: vi.fn().mockResolvedValue(null) });

    const imgObj = {
      id: 'img_fallback_test',
      type: 'image',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      mimeType: 'image/png',
      assetHash: 'b'.repeat(64),
      imageData: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    };

    const result = await Promise.race([
      imageCache.ensureLoaded(imgObj),
      new Promise((_, reject) => setTimeout(() => reject(new Error('fallback ensureLoaded deadlocked')), 250)),
    ]);

    expect(result).toBe(fakeBitmap);
  });

  it('rejects style/animation tags, style attributes, and entity-encoded unsafe URLs in .nym.svg imports', () => {
    const doc = new DocStore('audit-svg-sec');
    doc.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_1', x: 20, y: 20, width: 120, height: 60, text: 'Auth' }));
    const validSvg = createValidEditableSvg(doc);

    expect(parseAndValidateNymSvg(validSvg).valid).toBe(true);

    const payloads = [
      validSvg.replace('</svg>', '<style>text{fill:red}</style></svg>'),
      validSvg.replace('</svg>', '<rect x="0" y="0" width="10" height="10" style="fill:url(javascript:alert(1))" /></svg>'),
      validSvg.replace('</svg>', '<animate attributeName="href" to="javascript:alert(1)" /></svg>'),
      validSvg.replace('</svg>', '<set attributeName="onmouseover" to="alert(1)" /></svg>'),
      validSvg.replace('</svg>', '<a href="&#x6a;avascript:alert(1)"><text>x</text></a></svg>'),
      validSvg.replace('</svg>', '<a xlink:href="&amp;#106;avascript&#58;alert(1)"><text>x</text></a></svg>'),
      validSvg.replace('</svg>', '<image href="data:image/svg+xml;base64,PHN2Zy8+" width="10" height="10" /></svg>'),
    ];

    for (const bad of payloads) {
      const res = parseAndValidateNymSvg(bad);
      expect(res.valid).toBe(false);
    }

    // Valid embedded base64 PNG image data URIs remain accepted
    const withSafeImage = validSvg.replace(
      '</svg>',
      '<image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10" /></svg>',
    );
    expect(parseAndValidateNymSvg(withSafeImage).valid).toBe(true);
  });

  it('flips context menu submenu left when right overflow exceeds left clearance on medium viewports', () => {
    const pos = computeContextMenuPosition(215, 200, { left: 0, top: 0, width: 650, height: 600 });
    expect(pos.flipX).toBe('false');
    expect(pos.subFlipX).toBe('true');

    const mobile = computeContextMenuPosition(320, 400, { left: 0, top: 0, width: 360, height: 740 });
    expect(mobile.mobile).toBe('true');
  });

  it('renders frames behind non-frame thumbnails in MinimapRenderer regardless of insertion order', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const calls = [];
    const fakeCtx = {
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      clearRect: () => {},
      fillRect: () => calls.push('fillRect'),
      strokeRect: () => calls.push('strokeRect'),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
    };
    const fakeCanvas = {
      offsetParent: {},
      width: 160,
      height: 100,
      getContext: () => fakeCtx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 160, height: 100 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const doc = new DocStore('audit-minimap');
    // Insert sticky BEFORE frame so raw insertion order puts frame after sticky
    doc.addObject(createBoardObject(OBJECT_TYPES.STICKY, { id: 'stk_1', x: 40, y: 40, width: 140, height: 120, text: 'First' }));
    doc.addObject(createBoardObject(OBJECT_TYPES.FRAME, { id: 'frm_1', x: 0, y: 0, width: 400, height: 300, label: 'Later Frame' }));

    const minimap = new MinimapRenderer({
      canvas: fakeCanvas,
      viewport: {
        zoom: 1,
        offsetX: 0,
        offsetY: 0,
        getVisibleBounds: () => ({ minX: -200, minY: -200, maxX: 600, maxY: 500 }),
      },
      docStore: doc,
      getStageSize: () => ({ width: 800, height: 700 }),
      theme: 'dark',
    });

    minimap.render();
    // calls[0] = minimap background fillRect
    // calls[1] = frame strokeRect (drawn before sticky!)
    // calls[2] = sticky fillRect
    // calls[3..4] = viewport fillRect + strokeRect
    expect(calls[0]).toBe('fillRect');
    expect(calls[1]).toBe('strokeRect');
    expect(calls[2]).toBe('fillRect');
    minimap.destroy();
  });
});
