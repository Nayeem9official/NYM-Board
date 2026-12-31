import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { OBJECT_TYPES, createBoardObject } from '../../src/objects/document-schema.js';
import { exportDocumentToMermaid } from '../../src/canvas/exporter.js';
import { getSortedFrames, computeFrameCamera } from '../../src/canvas/presentation-controller.js';
import { AwarenessStore } from '../../src/collaboration/awareness.js';
import { MESSAGE_TYPES, createEnvelope, validateProtocolMessage } from '../../src/collaboration/message-protocol.js';
import { TOOLS } from '../../src/tools/tool-constants.js';

const ROOT = process.cwd();

describe('Signature Feature — Frame-to-Slide Presentation & Live Laser Pointer', () => {
  it('sorts frames in natural reading order (row buckets top-to-bottom, left-to-right)', () => {
    const fRow2Left = createBoardObject(OBJECT_TYPES.FRAME, { id: 'f_2l', x: 0, y: 500, width: 300, height: 200, label: 'Slide 3' });
    const fRow1Right = createBoardObject(OBJECT_TYPES.FRAME, { id: 'f_1r', x: 500, y: 30, width: 300, height: 200, label: 'Slide 2' });
    const fRow1Left = createBoardObject(OBJECT_TYPES.FRAME, { id: 'f_1l', x: 0, y: 0, width: 300, height: 200, label: 'Slide 1' });
    const rect = createBoardObject(OBJECT_TYPES.RECT, { id: 'r_ignore', x: -50, y: -50, width: 80, height: 60 });

    const sorted = getSortedFrames([fRow2Left, rect, fRow1Right, fRow1Left]);
    expect(sorted.map((f) => f.label)).toEqual(['Slide 1', 'Slide 2', 'Slide 3']);
  });

  it('computes a camera transform fitting a frame centered inside the viewport', () => {
    const frame = createBoardObject(OBJECT_TYPES.FRAME, {
      x: 100,
      y: 200,
      width: 600,
      height: 400,
      label: 'Architecture',
    });
    const cam = computeFrameCamera(frame, 1280, 720, 60);
    expect(cam.zoom).toBeGreaterThan(0.1);
    expect(cam.zoom).toBeLessThanOrEqual(2.5);

    const screenLeft = frame.x * cam.zoom + cam.offsetX;
    const screenRight = (frame.x + frame.width) * cam.zoom + cam.offsetX;
    const screenBottom = (frame.y + frame.height) * cam.zoom + cam.offsetY;
    expect(screenLeft).toBeGreaterThanOrEqual(55);
    expect(screenRight).toBeLessThanOrEqual(1225);
    expect(screenBottom).toBeLessThanOrEqual(665);
  });

  it('syncs optional laser pointer flag safely via Awareness & validates protocol type', () => {
    const broadcasts = [];
    const awareness = new AwarenessStore({
      profile: { peerId: 'peer_presenter1', name: 'Host' },
      pruneIntervalMs: 0,
      onBroadcast: (payload) => broadcasts.push(payload),
    });

    expect(TOOLS.LASER).toBe('laser');
    awareness.setLocalCursor({ x: 120, y: 240 }, { laser: true });
    expect(broadcasts.length).toBe(1);
    expect(broadcasts[0].laser).toBe(true);

    const validEnv = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_presenter1', broadcasts[0]);
    expect(validateProtocolMessage(validEnv).valid).toBe(true);

    const badEnv = createEnvelope(MESSAGE_TYPES.AWARENESS, 'peer_presenter1', {
      ...broadcasts[0],
      laser: 'yes',
    });
    expect(validateProtocolMessage(badEnv).valid).toBe(false);

    const receiver = new AwarenessStore({
      profile: { peerId: 'peer_viewer1', name: 'Viewer' },
      pruneIntervalMs: 0,
    });
    receiver.updateRemote(broadcasts[0]);
    expect(receiver.getRemotePeers()[0].laser).toBe(true);

    awareness.destroy();
    receiver.destroy();
  });
});

describe('Signature Feature — One-Click Mermaid.js Architecture Export', () => {
  it('converts Frames, Shapes, Text labels, Sticky Notes, and Arrows into safe Mermaid syntax', () => {
    const store = new DocStore('mermaid-test');

    const frame = createBoardObject(OBJECT_TYPES.FRAME, {
      id: 'frame_core',
      x: 0,
      y: 0,
      width: 500,
      height: 300,
      label: 'Edge Layer',
    });
    const rectA = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_client',
      x: 40,
      y: 80,
      width: 140,
      height: 80,
    });
    const textA = createBoardObject(OBJECT_TYPES.TEXT, {
      id: 'text_client',
      x: 55,
      y: 105,
      text: 'Web Client',
    });
    const ellipseB = createBoardObject(OBJECT_TYPES.ELLIPSE, {
      id: 'ell_worker',
      x: 280,
      y: 80,
      width: 140,
      height: 80,
    });
    const textB = createBoardObject(OBJECT_TYPES.TEXT, {
      id: 'text_worker',
      x: 300,
      y: 105,
      text: 'CF Worker',
    });
    const sticky = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'sticky_note',
      x: 600,
      y: 80,
      width: 180,
      height: 120,
      text: '%%{init: evil}%% "Safe" <Note>',
    });
    const arrow = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_1',
      x: 180,
      y: 120,
      x2: 280,
      y2: 120,
      startAnchor: { objectId: rectA.id, anchor: 'right' },
      endAnchor: { objectId: ellipseB.id, anchor: 'left' },
    });
    const line = createBoardObject(OBJECT_TYPES.LINE, {
      id: 'line_1',
      x: 420,
      y: 120,
      x2: 600,
      y2: 120,
    });

    store.addObjects([frame, rectA, textA, ellipseB, textB, sticky, arrow, line]);
    const mmd = exportDocumentToMermaid(store, { direction: 'LR' });

    expect(mmd.startsWith('flowchart LR')).toBe(true);
    expect(mmd).toContain('subgraph F1["Edge Layer"]');
    expect(mmd).toContain('["Web Client"]');
    expect(mmd).toContain('(["CF Worker"])');
    expect(mmd).toContain('-->');
    expect(mmd).toContain('---');
    // Must neutralize Mermaid directive injections & raw angle brackets/quotes
    expect(mmd).not.toContain('%%{');
    expect(mmd).not.toContain('<Note>');
    expect(mmd).toContain('&quot;Safe&quot;');
    expect(mmd).toContain('&lt;Note&gt;');

    store.destroy();
  });

  it('handles an empty board gracefully', () => {
    const store = new DocStore('mermaid-empty');
    expect(exportDocumentToMermaid(store)).toBe('flowchart LR\n  N1["Empty Board"]');
    store.destroy();
  });
});

describe('Layout Overlap & Strict CSP Regression Checks', () => {
  it('avoids tool-dock click interception in E2E and enforces compact dock on short viewports', () => {
    const e2eSrc = fs.readFileSync(path.join(ROOT, 'tests/e2e/run-e2e.mjs'), 'utf8');
    expect(e2eSrc).not.toContain('position: { x: 40, y: 40 }');
    expect(e2eSrc).toContain('checkNoDockOverlap');

    const layoutCss = fs.readFileSync(path.join(ROOT, 'assets/css/layout.css'), 'utf8');
    expect(layoutCss).toContain('max-height: 820px');
    expect(layoutCss).toContain('.presentation-bar');

    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/app/main.js'), 'utf8');
    expect(mainSrc).not.toContain('.style.');
  });
});
