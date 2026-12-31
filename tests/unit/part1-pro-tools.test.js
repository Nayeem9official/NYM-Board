import { describe, expect, it } from 'vitest';
import { STICKY_PALETTE, FILL_PALETTE } from '../../src/app/config.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  getConnectionAnchors,
  findNearestAnchor,
  getConnectedArrowUpdates,
  hitTestHandle,
  hitTestObject,
  getObjectBounds,
} from '../../src/objects/object-geometry.js';
import { detectImageMimeFromBytes, fitDimensions } from '../../src/utils/image-import.js';
import { validateBoardObject, sanitizeBoardObject } from '../../src/utils/validation.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import {
  exportDocumentToSvg,
  parseAndValidateImportJson,
  exportDocumentToJson,
} from '../../src/canvas/exporter.js';

// Tiny valid 1x1 PNG encoded as base64 (safe raster test fixture)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('Part 1 — Pro Drawing Tools & Export', () => {
  it('supports pastel sticky palette colors and validates sticky resizing', () => {
    expect(STICKY_PALETTE.length).toBeGreaterThanOrEqual(6);
    for (const color of STICKY_PALETTE) {
      expect(FILL_PALETTE).toContain(color);
      const sticky = createBoardObject(OBJECT_TYPES.STICKY, {
        x: 20,
        y: 30,
        width: 220,
        height: 160,
        fillColor: color,
        text: 'Sprint Goal',
      });
      expect(sticky.fillColor).toBe(color);
      expect(validateBoardObject(sticky).valid).toBe(true);
    }
  });

  it('computes rotated connection anchors and snaps arrows cleanly between shapes', () => {
    const rectA = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_a_01',
      x: 0,
      y: 0,
      width: 100,
      height: 60,
    });
    const stickyB = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'sticky_b_01',
      x: 200,
      y: 0,
      width: 120,
      height: 100,
      fillColor: '#ede9fe',
    });

    const anchorsA = getConnectionAnchors(rectA);
    expect(anchorsA.map((a) => a.anchor)).toEqual(['top', 'right', 'bottom', 'left']);
    const rightA = anchorsA.find((a) => a.anchor === 'right');
    expect(rightA).toMatchObject({ x: 100, y: 30 });

    const snap = findNearestAnchor({ x: 104, y: 28 }, [rectA, stickyB], 1);
    expect(snap).not.toBeNull();
    expect(snap.objectId).toBe('rect_a_01');
    expect(snap.anchor).toBe('right');

    const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arrow_01',
      x: rightA.x,
      y: rightA.y,
      x2: 200,
      y2: 50,
      startAnchor: { objectId: rectA.id, anchor: 'right' },
      endAnchor: { objectId: stickyB.id, anchor: 'left' },
    });

    expect(hitTestHandle({ x: 100, y: 30 }, [arrow], 1)).toBe('start');
    expect(hitTestHandle({ x: 200, y: 50 }, [arrow], 1)).toBe('end');

    const movedA = { ...rectA, x: 20, y: 40 };
    const updates = getConnectedArrowUpdates(new Map([[rectA.id, movedA]]), [rectA, stickyB, arrow]);
    expect(updates).toEqual([
      {
        id: arrow.id,
        patch: { x: 120, y: 70 },
      },
    ]);

    // Rotated shape anchor moves accurately with rotation
    const rotated = { ...rectA, rotation: Math.PI / 2 };
    const rotRight = getConnectionAnchors(rotated).find((a) => a.anchor === 'right');
    expect(rotRight.x).toBeCloseTo(50, 3);
    expect(rotRight.y).toBeCloseTo(80, 3);

    // Rejects invalid anchor sides
    expect(
      validateBoardObject({
        ...arrow,
        startAnchor: { objectId: rectA.id, anchor: 'diagonal' },
      }).valid,
    ).toBe(false);
  });

  it('validates image magic bytes, blocks SVG payloads, and sanitizes image objects', () => {
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      ),
    ).toBe('image/png');
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]),
      ),
    ).toBe('image/jpeg');
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]),
      ),
    ).toBe('image/gif');
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe('image/webp');

    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(detectImageMimeFromBytes(svgBytes)).toBeNull();

    const fitted = fitDimensions(2000, 1000, 400, 400);
    expect(fitted).toEqual({ width: 400, height: 200 });

    const imgObj = createBoardObject(OBJECT_TYPES.IMAGE, {
      id: 'img_001',
      x: 10,
      y: 20,
      width: 160,
      height: 120,
      mimeType: 'image/png',
      imageData: TINY_PNG_BASE64,
      naturalWidth: 1,
      naturalHeight: 1,
    });
    expect(getObjectBounds(imgObj)).toMatchObject({ minX: 10, minY: 20, width: 160, height: 120 });
    expect(hitTestObject({ x: 50, y: 50 }, imgObj, 1)).toBe(true);
    expect(hitTestObject({ x: 300, y: 300 }, imgObj, 1)).toBe(false);

    // Block SVG MIME type and non-base64 payloads
    expect(validateBoardObject({ ...imgObj, mimeType: 'image/svg+xml' }).valid).toBe(false);
    expect(validateBoardObject({ ...imgObj, imageData: 'javascript:alert(1)' }).valid).toBe(false);

    const sanitized = sanitizeBoardObject({ ...imgObj, injected: 'bad' });
    expect(sanitized).not.toHaveProperty('injected');
    expect(sanitized.mimeType).toBe('image/png');
  });

  it('exports safe vector SVG with solid, grid, and transparent backgrounds and escapes XML', () => {
    const store = new DocStore('room-svg-01');
    store.setTitle('Q1 <Roadmap> & "Plan"');
    store.addObject(
      createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_s1', x: 0, y: 0, width: 100, height: 60, fillColor: '#dbeafe' }),
    );
    store.addObject(
      createBoardObject(OBJECT_TYPES.STICKY, {
        id: 'sticky_s1',
        x: 140,
        y: 0,
        width: 180,
        height: 120,
        fillColor: '#ffedd5',
        text: '<script>alert("xss")</script>',
      }),
    );
    store.addObject(
      createBoardObject(OBJECT_TYPES.ARROW, {
        id: 'arrow_s1',
        x: 100,
        y: 30,
        x2: 140,
        y2: 60,
        startAnchor: { objectId: 'rect_s1', anchor: 'right' },
        endAnchor: { objectId: 'sticky_s1', anchor: 'left' },
      }),
    );
    store.addObject(
      createBoardObject(OBJECT_TYPES.IMAGE, {
        id: 'img_s1',
        x: 0,
        y: 120,
        width: 120,
        height: 80,
        mimeType: 'image/png',
        imageData: TINY_PNG_BASE64,
        naturalWidth: 1,
        naturalHeight: 1,
      }),
    );

    const svgGrid = exportDocumentToSvg(store, { background: 'grid' });
    expect(svgGrid).toContain('<pattern id="nym-dot-grid"');
    expect(svgGrid).toContain('<polygon points=');
    expect(svgGrid).toContain(`data:image/png;base64,${TINY_PNG_BASE64}`);
    expect(svgGrid).not.toContain('<script>');
    expect(svgGrid).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(svgGrid).toContain('Q1 &lt;Roadmap&gt; &amp; &quot;Plan&quot;');

    const svgClear = exportDocumentToSvg(store, { background: 'transparent' });
    expect(svgClear).not.toContain('fill="#f6f7f9"');
    expect(svgClear).not.toContain('nym-dot-grid');

    // JSON round-trip preserves anchors & image objects
    const parsed = parseAndValidateImportJson(exportDocumentToJson(store));
    expect(parsed.valid).toBe(true);
    const importedArrow = parsed.data.objects.find((o) => o.id === 'arrow_s1');
    expect(importedArrow.startAnchor).toEqual({ objectId: 'rect_s1', anchor: 'right' });
    expect(parsed.data.objects.find((o) => o.id === 'img_s1').mimeType).toBe('image/png');

    store.destroy();
  });

  it('syncs sticky notes, anchored connectors, and images across two Yjs DocStores in real time', () => {
    const peerA = new DocStore('room-sync-part1');
    const peerB = new DocStore('room-sync-part1');
    peerA.subscribeUpdate((update, origin) => {
      if (origin !== 'remote') peerB.applyUpdate(update, 'remote');
    });
    peerB.subscribeUpdate((update, origin) => {
      if (origin !== 'remote') peerA.applyUpdate(update, 'remote');
    });

    const sticky = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'sticky_sync_1',
      x: 10,
      y: 20,
      width: 180,
      height: 140,
      fillColor: '#ede9fe',
      text: 'Shared Note',
    });
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_sync_1',
      x: 260,
      y: 20,
      width: 120,
      height: 80,
    });
    const connector = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arrow_sync_1',
      x: 190,
      y: 90,
      x2: 260,
      y2: 60,
      startAnchor: { objectId: sticky.id, anchor: 'right' },
      endAnchor: { objectId: rect.id, anchor: 'left' },
    });
    const image = createBoardObject(OBJECT_TYPES.IMAGE, {
      id: 'img_sync_1',
      x: 20,
      y: 220,
      width: 160,
      height: 120,
      mimeType: 'image/png',
      imageData: TINY_PNG_BASE64,
      naturalWidth: 1,
      naturalHeight: 1,
    });

    peerA.addObjects([sticky, rect, connector, image]);

    expect(peerB.getObjectCount()).toBe(4);
    expect(peerB.getObject('sticky_sync_1').fillColor).toBe('#ede9fe');
    expect(peerB.getObject('arrow_sync_1').startAnchor).toEqual({
      objectId: sticky.id,
      anchor: 'right',
    });
    expect(peerB.getObject('img_sync_1').imageData).toBe(TINY_PNG_BASE64);

    // Move sticky on peer B and ensure updated connector syncs back to peer A
    const movedSticky = { ...peerB.getObject(sticky.id), x: 50, y: 60 };
    const arrowUpdates = getConnectedArrowUpdates(
      new Map([[sticky.id, movedSticky]]),
      peerB.getAllObjects(),
    );
    peerB.updateObjects([
      { id: sticky.id, patch: { x: 50, y: 60 } },
      ...arrowUpdates,
    ]);

    expect(peerA.getObject('arrow_sync_1').x).toBe(230);
    expect(peerA.getObject('arrow_sync_1').y).toBe(130);

    peerA.destroy();
    peerB.destroy();
  });
});
