import { describe, it, expect } from 'vitest';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { validateBoardObject, sanitizeBoardObject } from '../../src/utils/validation.js';
import {
  hitTestObject,
  getConnectionAnchors,
  getQuickCreateHandles,
  getObjectBounds,
  resizeObjectPatch,
  canRotateObject,
  isConnectableObject,
  isQuickCreateEligible,
  computeElbowPath,
  computeConnectorPath,
  getConnectorEndTangent,
} from '../../src/objects/object-geometry.js';
import { renderObject } from '../../src/canvas/object-renderer.js';
import { exportDocumentToSvg, exportDocumentToMermaid } from '../../src/canvas/exporter.js';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createQuickCreatePair } from '../../src/tools/interaction-controller.js';
import { SHORTCUT_TO_TOOL, TOOLS } from '../../src/tools/tool-constants.js';

function createMockCtx() {
  const calls = [];
  const ctx = {
    calls,
    save: () => calls.push(['save']),
    restore: () => calls.push(['restore']),
    beginPath: () => calls.push(['beginPath']),
    closePath: () => calls.push(['closePath']),
    moveTo: (...a) => calls.push(['moveTo', ...a]),
    lineTo: (...a) => calls.push(['lineTo', ...a]),
    bezierCurveTo: (...a) => calls.push(['bezierCurveTo', ...a]),
    arcTo: (...a) => calls.push(['arcTo', ...a]),
    ellipse: (...a) => calls.push(['ellipse', ...a]),
    rect: (...a) => calls.push(['rect', ...a]),
    clip: () => calls.push(['clip']),
    fill: () => calls.push(['fill']),
    stroke: () => calls.push(['stroke']),
    translate: () => {},
    rotate: () => {},
    measureText: (txt) => ({ width: String(txt).length * 8 }),
    fillText: (text, x, y) => calls.push(['fillText', text, x, y]),
  };
  return ctx;
}

describe('Phase A: First-Class Diamond Shape', () => {
  it('registers diamond tool shortcut D without colliding with existing tools', () => {
    expect(TOOLS.DIAMOND).toBe('diamond');
    expect(SHORTCUT_TO_TOOL.d).toBe(TOOLS.DIAMOND);
  });

  it('validates polygon hit-testing (corners excluded, interior/edges included) and anchors', () => {
    const filled = createBoardObject(OBJECT_TYPES.DIAMOND, {
      id: 'diam_1',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      fillColor: '#fef3c7',
      strokeColor: '#d97706',
    });

    expect(validateBoardObject(filled).valid).toBe(true);
    expect(canRotateObject(filled)).toBe(true);
    expect(isConnectableObject(filled)).toBe(true);
    expect(isQuickCreateEligible(filled)).toBe(true);

    // Center & mid-edges are inside filled diamond; outer bounding corners are NOT
    expect(hitTestObject({ x: 50, y: 50 }, filled, 1)).toBe(true);
    expect(hitTestObject({ x: 50, y: 2 }, filled, 1)).toBe(true);
    expect(hitTestObject({ x: 5, y: 5 }, filled, 1)).toBe(false);
    expect(hitTestObject({ x: 95, y: 95 }, filled, 1)).toBe(false);

    // Unfilled diamond hits diagonal edge only, not empty center
    const unfilled = createBoardObject(OBJECT_TYPES.DIAMOND, {
      id: 'diam_2',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      fillColor: 'transparent',
      strokeColor: '#111827',
    });
    expect(hitTestObject({ x: 50, y: 50 }, unfilled, 1)).toBe(false);
    expect(hitTestObject({ x: 75, y: 25 }, unfilled, 1)).toBe(true); // midpoint of top->right edge

    // 4 cardinal anchors land directly on diamond vertices
    const anchors = getConnectionAnchors(filled);
    expect(anchors.map((a) => [a.anchor, a.x, a.y])).toEqual([
      ['top', 50, 0],
      ['right', 100, 50],
      ['bottom', 50, 100],
      ['left', 0, 50],
    ]);

    expect(getQuickCreateHandles(filled, 1).length).toBe(4);
    const resized = resizeObjectPatch(
      filled,
      { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100 },
      { minX: 0, minY: 0, maxX: 160, maxY: 120, width: 160, height: 120 },
    );
    expect(resized).toEqual({ x: 0, y: 0, width: 160, height: 120 });
  });
});

describe('Phase A: Embedded Shape Labels (Canvas, SVG, PNG, Mermaid, Undo)', () => {
  it('validates, sanitizes, undoes, and exports embedded labels across rect/ellipse/diamond', () => {
    const store = new DocStore('phase-a-labels');
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_lbl_1',
      x: 0,
      y: 0,
      width: 160,
      height: 80,
      text: 'API Gateway',
      fontSize: 15,
      fillColor: '#ffffff',
    });
    const diamond = createBoardObject(OBJECT_TYPES.DIAMOND, {
      id: 'diam_lbl_1',
      x: 240,
      y: -10,
      width: 120,
      height: 120,
      text: 'Auth OK?',
      fillColor: '#fef3c7',
    });
    const ellipse = createBoardObject(OBJECT_TYPES.ELLIPSE, {
      id: 'elli_lbl_1',
      x: 440,
      y: 10,
      width: 140,
      height: 80,
      text: 'Cache <Hit>',
      fillColor: '#eff6ff',
    });

    // Validation rejects non-string text
    expect(validateBoardObject({ ...rect, text: 123 }).valid).toBe(false);
    // Sanitizer preserves valid text/fontSize and strips unknown props
    const sanitized = sanitizeBoardObject({ ...rect, evil: true });
    expect(sanitized.text).toBe('API Gateway');
    expect(sanitized.fontSize).toBe(15);
    expect(sanitized).not.toHaveProperty('evil');

    store.addObjects([rect, diamond, ellipse]);
    store.stopCapturing();

    // Update label in single UndoManager transaction
    store.updateObject(rect.id, { text: 'Edge Gateway' });
    expect(store.getObject(rect.id).text).toBe('Edge Gateway');
    store.undo();
    expect(store.getObject(rect.id).text).toBe('API Gateway');
    store.redo();
    expect(store.getObject(rect.id).text).toBe('Edge Gateway');

    // Canvas 2D renders clipped, wrapped label text inside diamond
    const ctx = createMockCtx();
    renderObject(ctx, diamond);
    expect(ctx.calls.some((c) => c[0] === 'clip')).toBe(true);
    expect(ctx.calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('Auth'))).toBe(true);

    // SVG export includes <polygon> for diamond and XML-escaped embedded labels
    const svg = exportDocumentToSvg(store);
    expect(svg).toContain('<polygon points=');
    expect(svg).toContain('Edge Gateway');
    expect(svg).toContain('Auth');
    expect(svg).toContain('Cache');
    expect(svg).toContain('&lt;Hit&gt;');
    expect(svg).not.toContain('<Hit>');

    // Mermaid export prefers embedded labels and emits diamond syntax {"..."}
    store.addObject(
      createBoardObject(OBJECT_TYPES.ARROW, {
        id: 'arr_mmd_1',
        x: 160,
        y: 40,
        x2: 240,
        y2: 50,
        routing: 'elbow',
        startAnchor: { objectId: rect.id, anchor: 'right' },
        endAnchor: { objectId: diamond.id, anchor: 'left' },
      }),
    );
    const mmd = exportDocumentToMermaid(store);
    expect(mmd).toContain('["Edge Gateway"]');
    expect(mmd).toContain('{"Auth OK?"}');
    expect(mmd).toContain('(["Cache &lt;Hit&gt;"])');
    expect(mmd).toContain('-->');

    store.destroy();
  });
});

describe('Phase A: Orthogonal / Elbow & Curved Connectors', () => {
  it('computes strictly 90-degree orthogonal segments and exact end tangents', () => {
    const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_elbow_1',
      x: 100,
      y: 100,
      x2: 300,
      y2: 220,
      routing: 'elbow',
      startAnchor: { objectId: 'node_a', anchor: 'right' },
      endAnchor: { objectId: 'node_b', anchor: 'left' },
    });

    expect(validateBoardObject(arrow).valid).toBe(true);
    expect(validateBoardObject({ ...arrow, routing: 'zigzag' }).valid).toBe(false);

    const pts = computeElbowPath(arrow);
    expect(pts.length).toBe(4);
    // Every consecutive segment must be strictly horizontal or strictly vertical
    for (let i = 0; i < pts.length - 1; i += 1) {
      const sameX = Math.abs(pts[i].x - pts[i + 1].x) < 0.01;
      const sameY = Math.abs(pts[i].y - pts[i + 1].y) < 0.01;
      expect(sameX || sameY).toBe(true);
    }

    // End tangent points right (+X) into left anchor
    const path = computeConnectorPath(arrow);
    const tangent = getConnectorEndTangent(path);
    expect(tangent.x).toBeGreaterThan(0);
    expect(Math.abs(tangent.y)).toBeLessThan(0.01);

    // Hit-testing hits the vertical elbow bridge at midX=200, NOT the empty diagonal
    expect(hitTestObject({ x: 200, y: 160 }, arrow, 1)).toBe(true);
    expect(hitTestObject({ x: 110, y: 210 }, arrow, 1)).toBe(false);

    // Same-side anchor detour extends bounds so culling never clips the bent path
    const detour = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_detour_1',
      x: 100,
      y: 100,
      x2: 100,
      y2: 220,
      routing: 'elbow',
      startAnchor: { objectId: 'node_a', anchor: 'right' },
      endAnchor: { objectId: 'node_b', anchor: 'right' },
    });
    const b = getObjectBounds(detour);
    expect(b.maxX).toBeGreaterThan(100);

    // Curved connector renders cubic Bezier on Canvas & SVG
    const curved = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_curve_1',
      x: 0,
      y: 0,
      x2: 200,
      y2: 100,
      routing: 'curved',
      startAnchor: { objectId: 'node_a', anchor: 'right' },
      endAnchor: { objectId: 'node_b', anchor: 'left' },
    });
    const ctx = createMockCtx();
    renderObject(ctx, curved);
    expect(ctx.calls.some((c) => c[0] === 'bezierCurveTo')).toBe(true);

    // SVG export outputs <polyline> for elbow and <path> for curved
    const store = new DocStore('phase-a-routing');
    store.addObjects([arrow, curved]);
    const svg = exportDocumentToSvg(store);
    expect(svg).toContain('<polyline points=');
    expect(svg).toContain(' C ');

    // Quick-create inherits active elbow routing
    const src = createBoardObject(OBJECT_TYPES.DIAMOND, {
      id: 'src_diam',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });
    const pair = createQuickCreatePair(src, 'right', { routing: 'elbow' });
    expect(pair.node.type).toBe(OBJECT_TYPES.DIAMOND);
    expect(pair.arrow.routing).toBe('elbow');

    store.destroy();
  });
});
