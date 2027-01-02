import { describe, it, expect } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  exportDocumentToEditableSvg,
  exportDocumentToSvg,
  parseAndValidateNymSvg,
  importNymSvgIntoDocStore,
} from '../../src/canvas/exporter.js';
import {
  normalizeExcalidrawColor,
  parseAndConvertExcalidraw,
  importExcalidrawIntoDocStore,
  importBoardFileIntoDocStore,
} from '../../src/canvas/excalidraw-importer.js';
import { buildCommandRegistry } from '../../src/ui/command-palette.js';

describe('Phase E: Editable .nym.svg export & re-import', () => {
  it('round-trips shapes, embedded labels, elbow connectors, groups, sticky unicode, and frames via .nym.svg', () => {
    const source = new DocStore('svg-roundtrip-src');
    source.setTitle('System Architecture — v2');

    const frame = createBoardObject(OBJECT_TYPES.FRAME, {
      id: 'frm_01',
      x: 20,
      y: 20,
      width: 620,
      height: 360,
      label: 'Core Pipeline',
    });
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_01',
      x: 60,
      y: 90,
      width: 150,
      height: 80,
      fillColor: '#dbeafe',
      strokeColor: '#2563eb',
      text: 'API <Gateway>',
      fontSize: 16,
      groupId: 'grp_alpha',
    });
    const diamond = createBoardObject(OBJECT_TYPES.DIAMOND, {
      id: 'dia_01',
      x: 320,
      y: 80,
      width: 140,
      height: 100,
      fillColor: '#fef3c7',
      strokeColor: '#d97706',
      text: 'Valid Token?',
      fontSize: 15,
      groupId: 'grp_alpha',
    });
    const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_01',
      x: 210,
      y: 130,
      x2: 320,
      y2: 130,
      routing: 'elbow',
      startAnchor: { objectId: 'rect_01', anchor: 'right' },
      endAnchor: { objectId: 'dia_01', anchor: 'left' },
    });
    const sticky = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'stk_01',
      x: 60,
      y: 220,
      width: 180,
      height: 120,
      text: 'Note: Check latency → <50ms 🚀',
    });
    const pen = createBoardObject(OBJECT_TYPES.PEN, {
      id: 'pen_01',
      x: 340,
      y: 230,
      points: [
        { x: 0, y: 0 },
        { x: 24, y: 12 },
        { x: 48, y: 4 },
      ],
    });

    source.addObjects([frame, rect, diamond, arrow, sticky, pen]);

    const editableSvg = exportDocumentToEditableSvg(source, { theme: 'light', background: 'solid' });
    expect(editableSvg).toContain('<svg ');
    expect(editableSvg).toContain('<metadata id="nym-board-scene" data-version="1" data-encoding="base64">');
    expect(editableSvg).toContain('<polygon ');

    // Plain Export SVG should not inject scene metadata
    const plainSvg = exportDocumentToSvg(source, { theme: 'light', background: 'solid' });
    expect(plainSvg).not.toContain('nym-board-scene');

    const target = new DocStore('svg-roundtrip-dst');
    target.addObject(
      createBoardObject(OBJECT_TYPES.ELLIPSE, { id: 'old_01', x: 0, y: 0, width: 40, height: 40 }),
    );

    const res = importBoardFileIntoDocStore(editableSvg, target, { filename: 'system-arch.nym.svg' });
    expect(res).toMatchObject({
      valid: true,
      count: 6,
      title: 'System Architecture — v2',
      source: 'nym-svg',
    });

    expect(target.getObjectCount()).toBe(6);
    expect(target.getObject('rect_01')?.text).toBe('API <Gateway>');
    expect(target.getObject('rect_01')?.groupId).toBe('grp_alpha');
    expect(target.getObject('dia_01')?.type).toBe('diamond');
    expect(target.getObject('dia_01')?.groupId).toBe('grp_alpha');
    expect(target.getObject('arr_01')?.routing).toBe('elbow');
    expect(target.getObject('arr_01')?.startAnchor).toEqual({ objectId: 'rect_01', anchor: 'right' });
    expect(target.getObject('arr_01')?.endAnchor).toEqual({ objectId: 'dia_01', anchor: 'left' });
    expect(target.getObject('stk_01')?.text).toBe('Note: Check latency → <50ms 🚀');
    expect(target.getObject('frm_01')?.label).toBe('Core Pipeline');
    expect(target.getObject('pen_01')?.points).toHaveLength(3);

    // Single Yjs transaction undo restores prior board
    target.undo();
    expect(target.getObjectCount()).toBe(1);
    expect(target.getObject('old_01')).not.toBeNull();

    source.destroy();
    target.destroy();
  });

  it('rejects plain SVGs and SVGs containing unsafe script, foreignObject, event handlers, or javascript URLs', () => {
    const plainSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    expect(parseAndValidateNymSvg(plainSvg).valid).toBe(false);

    const store = new DocStore('svg-sec-test');
    store.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'r1_safe', x: 0, y: 0, width: 80, height: 60 }));
    const validSvg = exportDocumentToEditableSvg(store);

    const withScript = validSvg.replace('</svg>', '<script>alert(1)</script></svg>');
    expect(parseAndValidateNymSvg(withScript).valid).toBe(false);

    const withForeignObject = validSvg.replace('</svg>', '<foreignObject><div>xss</div></foreignObject></svg>');
    expect(parseAndValidateNymSvg(withForeignObject).valid).toBe(false);

    const withOnload = validSvg.replace('<svg ', '<svg onload="alert(1)" ');
    expect(parseAndValidateNymSvg(withOnload).valid).toBe(false);

    const withOnerror = validSvg.replace('</svg>', '<image href="x" onerror="alert(1)"/></svg>');
    expect(parseAndValidateNymSvg(withOnerror).valid).toBe(false);

    const withJavascriptHref = validSvg.replace('</svg>', '<a href="javascript:alert(1)"><text>x</text></a></svg>');
    expect(parseAndValidateNymSvg(withJavascriptHref).valid).toBe(false);

    const withBadBase64 = validSvg.replace(
      /(<metadata\b[^>]*><!\[CDATA\[)[\s\S]*?(\]\]><\/metadata>)/,
      '$1not_valid_base64!$2',
    );
    expect(parseAndValidateNymSvg(withBadBase64).valid).toBe(false);

    const withFutureVersion = validSvg.replace('data-version="1"', 'data-version="99"');
    expect(parseAndValidateNymSvg(withFutureVersion).valid).toBe(false);

    const importFail = importNymSvgIntoDocStore(withScript, store);
    expect(importFail.valid).toBe(false);
    expect(store.getObjectCount()).toBe(1);
    store.destroy();
  });
});

describe('Phase E: .excalidraw file importer', () => {
  it('maps rectangles, diamonds, ellipses, bound labels, elbow arrows with bindings, freedraw, frames, and groups', () => {
    const sampleExcalidraw = {
      type: 'excalidraw',
      version: 2,
      source: 'https://excalidraw.com',
      elements: [
        {
          id: 'frame-1',
          type: 'frame',
          x: 0,
          y: 0,
          width: 700,
          height: 420,
          name: 'Auth Flow',
          strokeColor: '#64748b',
          backgroundColor: 'transparent',
          strokeWidth: 2,
          opacity: 100,
          angle: 0,
          groupIds: [],
          isDeleted: false,
        },
        {
          id: 'rect-1',
          type: 'rectangle',
          x: 60,
          y: 120,
          width: 160,
          height: 80,
          strokeColor: '#1e40af',
          backgroundColor: 'rgb(219, 234, 254)',
          strokeWidth: 2,
          opacity: 90,
          angle: 0,
          groupIds: ['ex-grp-1'],
          boundElements: [
            { id: 'txt-bound-rect', type: 'text' },
            { id: 'arrow-1', type: 'arrow' },
          ],
          isDeleted: false,
        },
        {
          id: 'txt-bound-rect',
          type: 'text',
          containerId: 'rect-1',
          x: 80,
          y: 145,
          width: 120,
          height: 30,
          text: 'Client Login',
          fontSize: 18,
          strokeColor: '#1e293b',
          opacity: 100,
          isDeleted: false,
        },
        {
          id: 'dia-1',
          type: 'diamond',
          x: 340,
          y: 100,
          width: 140,
          height: 120,
          strokeColor: 'orange',
          backgroundColor: '#fef3c7',
          strokeWidth: 2,
          opacity: 100,
          angle: 0,
          groupIds: ['ex-grp-1'],
          boundElements: [{ id: 'txt-bound-dia', type: 'text' }],
          isDeleted: false,
        },
        {
          id: 'txt-bound-dia',
          type: 'text',
          x: 370,
          y: 148,
          width: 80,
          height: 24,
          text: 'MFA?',
          fontSize: 16,
          strokeColor: '#1e293b',
          opacity: 100,
          isDeleted: false,
        },
        {
          id: 'ell-neg',
          type: 'ellipse',
          x: 620,
          y: 200,
          width: -80,
          height: -80,
          strokeColor: '#16a34a',
          backgroundColor: '#dcfce7',
          strokeWidth: 2,
          opacity: 50,
          isDeleted: false,
        },
        {
          id: 'arrow-1',
          type: 'arrow',
          x: 220,
          y: 160,
          width: 120,
          height: 0,
          points: [
            [0, 0],
            [60, 0],
            [60, 0],
            [120, 0],
          ],
          elbowed: true,
          startBinding: { elementId: 'rect-1', focus: 0, gap: 4 },
          endBinding: { elementId: 'dia-1', focus: 0, gap: 4 },
          strokeColor: '#0f172a',
          strokeWidth: 2,
          opacity: 100,
          isDeleted: false,
        },
        {
          id: 'pen-1',
          type: 'freedraw',
          x: 80,
          y: 280,
          points: [
            [0, 0],
            [15, 10],
            [35, -5],
          ],
          strokeColor: '#dc2626',
          strokeWidth: 3,
          opacity: 100,
          isDeleted: false,
        },
        {
          id: 'txt-free',
          type: 'text',
          x: 240,
          y: 290,
          text: 'Standalone Note',
          fontSize: 20,
          strokeColor: '#334155',
          opacity: 100,
          isDeleted: false,
        },
        {
          id: 'deleted-1',
          type: 'rectangle',
          x: 0,
          y: 0,
          width: 50,
          height: 50,
          isDeleted: true,
        },
      ],
    };

    const parsed = parseAndConvertExcalidraw(JSON.stringify(sampleExcalidraw), {
      filename: 'auth-flow-diagram.excalidraw',
    });
    expect(parsed.valid).toBe(true);
    expect(parsed.data.title).toBe('auth flow diagram');
    // 1 frame + 1 rect + 1 diamond + 1 ellipse + 1 arrow + 1 pen + 1 standalone text = 7 (2 bound texts consumed, 1 deleted skipped)
    expect(parsed.data.objects).toHaveLength(7);

    const byType = (t) => parsed.data.objects.filter((o) => o.type === t);
    const frame = byType('frame')[0];
    expect(frame.label).toBe('Auth Flow');

    const rect = byType('rect')[0];
    expect(rect.text).toBe('Client Login');
    expect(rect.fillColor).toBe('#dbeafe');
    expect(rect.opacity).toBeCloseTo(0.9, 2);

    const dia = byType('diamond')[0];
    expect(dia.text).toBe('MFA?');
    expect(dia.strokeColor).toBe('#f97316');
    expect(dia.groupId).toBe(rect.groupId);
    expect(dia.groupId).toBeTruthy();

    const ell = byType('ellipse')[0];
    expect(ell.x).toBe(540);
    expect(ell.y).toBe(120);
    expect(ell.width).toBe(80);
    expect(ell.height).toBe(80);
    expect(ell.opacity).toBeCloseTo(0.5, 2);

    const arrow = byType('arrow')[0];
    expect(arrow.routing).toBe('elbow');
    expect(arrow.startAnchor).toEqual({ objectId: rect.id, anchor: 'right' });
    expect(arrow.endAnchor).toEqual({ objectId: dia.id, anchor: 'left' });

    const pen = byType('pen')[0];
    expect(pen.points).toHaveLength(3);

    const freeText = byType('text');
    expect(freeText).toHaveLength(1);
    expect(freeText[0].text).toBe('Standalone Note');

    // Unified DocStore import + atomic undo
    const docStore = new DocStore('excalidraw-room');
    docStore.addObject(createBoardObject(OBJECT_TYPES.STICKY, { id: 'stk_prev', x: 10, y: 10, text: 'Prev' }));
    const res = importBoardFileIntoDocStore(JSON.stringify(sampleExcalidraw), docStore, {
      filename: 'auth-flow.json',
    });
    expect(res).toMatchObject({
      valid: true,
      count: 7,
      source: 'excalidraw',
    });
    expect(docStore.getObjectCount()).toBe(7);

    docStore.undo();
    expect(docStore.getObjectCount()).toBe(1);
    expect(docStore.getObject('stk_prev')).not.toBeNull();
    docStore.destroy();
  });

  it('rejects malformed, wrong-type, oversized Excalidraw files and unsafe SVG image payloads', () => {
    expect(parseAndConvertExcalidraw('').valid).toBe(false);
    expect(parseAndConvertExcalidraw('{broken').valid).toBe(false);
    expect(parseAndConvertExcalidraw(JSON.stringify({ type: 'not-excalidraw', elements: [] })).valid).toBe(false);
    expect(parseAndConvertExcalidraw(JSON.stringify({ type: 'excalidraw', elements: 'bad' })).valid).toBe(false);
    expect(parseAndConvertExcalidraw(JSON.stringify({ type: 'excalidraw', elements: [] })).valid).toBe(false);

    const tooMany = {
      type: 'excalidraw',
      elements: Array.from({ length: 10001 }, (_, i) => ({
        id: `e_${i}`,
        type: 'rectangle',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      })),
    };
    expect(parseAndConvertExcalidraw(JSON.stringify(tooMany)).valid).toBe(false);

    const unsafeSvgImagePayload = {
      type: 'excalidraw',
      elements: [
        {
          id: 'img-svg-xss',
          type: 'image',
          fileId: 'file-1',
          x: 0,
          y: 0,
          width: 100,
          height: 100,
        },
      ],
      files: {
        'file-1': {
          mimeType: 'image/svg+xml',
          dataURL: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
        },
      },
    };
    const store = new DocStore('excalidraw-sec');
    expect(importExcalidrawIntoDocStore(JSON.stringify(unsafeSvgImagePayload), store).valid).toBe(false);
    expect(store.getObjectCount()).toBe(0);
    store.destroy();

    expect(normalizeExcalidrawColor('rgba(255, 0, 0, 0.5)')).toBe('#ff000080');
    expect(normalizeExcalidrawColor('transparent')).toBe('transparent');
  });

  it('exposes Export Editable .nym.svg and Import File commands in Command Palette respecting read-only mode', () => {
    const commands = buildCommandRegistry({ isMac: false });
    const exportNymSvg = commands.find((c) => c.id === 'export:download-editable-svg');
    const importCmd = commands.find((c) => c.id === 'import:board-file');
    expect(exportNymSvg).toBeDefined();
    expect(importCmd).toBeDefined();
    expect(importCmd.isAvailable({ isReadOnly: false })).toEqual({ enabled: true });
    expect(importCmd.isAvailable({ isReadOnly: true }).enabled).toBe(false);
  });
});
