import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { getObjectBounds } from '../../src/objects/object-geometry.js';
import {
  ALIGNMENTS,
  DISTRIBUTIONS,
  computeAlignPatches,
  computeDistributePatches,
} from '../../src/objects/object-arrangement.js';
import {
  buildCommandRegistry,
  filterCommands,
  fuzzyScoreText,
} from '../../src/ui/command-palette.js';
import {
  buildContextMenuItems,
  computeContextMenuPosition,
} from '../../src/ui/context-menu.js';

const ROOT = process.cwd();

describe('Phase D — Alignment, Distribution, Z-Order, Command Palette & Context Menu', () => {
  it('aligns 2+ unlocked objects and bound arrows in one atomic Yjs Undo/Redo transaction', () => {
    const store = new DocStore('align-test');
    const a = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_a', x: 20, y: 100, width: 80, height: 40 });
    const b = createBoardObject(OBJECT_TYPES.ELLIPSE, { id: 'ell_b', x: 160, y: 40, width: 100, height: 60 });
    const locked = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_locked',
      x: 500,
      y: 300,
      width: 60,
      height: 60,
      locked: true,
    });
    const connector = createBoardObject(OBJECT_TYPES.ARROW, {
      id: 'arr_ab',
      x: 100,
      y: 120,
      x2: 160,
      y2: 70,
      startAnchor: { objectId: 'rect_a', anchor: 'right' },
      endAnchor: { objectId: 'ell_b', anchor: 'left' },
    });

    store.addObjects([a, b, locked, connector], 'seed');
    store.stopCapturing();

    // Selecting only 1 unlocked + 1 locked object should not align
    const insufficient = computeAlignPatches(['rect_a', 'rect_locked'], store.getAllObjects(), ALIGNMENTS.LEFT);
    expect(insufficient.patches).toHaveLength(0);
    expect(insufficient.lockedCount).toBe(1);

    // Align Left on [rect_a, ell_b, rect_locked] shifts ell_b.x from 160 -> 20 and leaves rect_locked untouched
    const leftRes = computeAlignPatches(['rect_a', 'ell_b', 'rect_locked'], store.getAllObjects(), ALIGNMENTS.LEFT);
    expect(leftRes.movedCount).toBe(1);
    store.updateObjects(leftRes.patches);

    expect(store.getObject('rect_a').x).toBe(20);
    expect(store.getObject('ell_b').x).toBe(20);
    expect(store.getObject('rect_locked').x).toBe(500);
    // Bound arrow endAnchor tracks updated ell_b left edge (x=20)
    expect(store.getObject('arr_ab').x2).toBe(20);

    // Single Undo restores both shape & attached arrow atomically
    expect(store.canUndo()).toBe(true);
    store.undo();
    expect(store.getObject('ell_b').x).toBe(160);
    expect(store.getObject('arr_ab').x2).toBe(160);

    expect(store.canRedo()).toBe(true);
    store.redo();
    expect(store.getObject('ell_b').x).toBe(20);
    expect(store.getObject('arr_ab').x2).toBe(20);

    // Test Middle vertical alignment & Right alignment on multiple objects
    const midRes = computeAlignPatches(['rect_a', 'ell_b'], store.getAllObjects(), ALIGNMENTS.MIDDLE);
    store.updateObjects(midRes.patches);
    const ba = getObjectBounds(store.getObject('rect_a'));
    const bb = getObjectBounds(store.getObject('ell_b'));
    expect(Math.abs(ba.cy - bb.cy)).toBeLessThan(0.01);

    const rightRes = computeAlignPatches(['rect_a', 'ell_b'], store.getAllObjects(), ALIGNMENTS.RIGHT);
    store.updateObjects(rightRes.patches);
    const ra = getObjectBounds(store.getObject('rect_a'));
    const rb = getObjectBounds(store.getObject('ell_b'));
    expect(Math.abs(ra.maxX - rb.maxX)).toBeLessThan(0.01);

    store.destroy();
  });

  it('distributes 3+ unequal-sized objects evenly horizontally and vertically with atomic undo', () => {
    const store = new DocStore('distribute-test');
    const r1 = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_1', x: 0, y: 0, width: 100, height: 40 });
    const r2 = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_2', x: 110, y: 60, width: 40, height: 60 });
    const r3 = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_3', x: 300, y: 200, width: 100, height: 40 });
    store.addObjects([r1, r2, r3], 'seed');
    store.stopCapturing();

    // < 3 unlocked objects returns no patches
    expect(computeDistributePatches(['rect_1', 'rect_2'], store.getAllObjects(), DISTRIBUTIONS.HORIZONTAL).patches).toHaveLength(0);

    // Total span: 0..400 = 400; widths: 100 + 40 + 100 = 240 => equal gap = 80 => rect_2.x moves to 180
    const horiz = computeDistributePatches(['rect_1', 'rect_2', 'rect_3'], store.getAllObjects(), DISTRIBUTIONS.HORIZONTAL);
    expect(horiz.patches).toHaveLength(1);
    store.updateObjects(horiz.patches);
    expect(store.getObject('rect_1').x).toBe(0);
    expect(store.getObject('rect_2').x).toBe(180);
    expect(store.getObject('rect_3').x).toBe(300);

    // Vertical span: 0..240 = 240; heights: 40 + 60 + 40 = 140 => equal gap = 50 => rect_2.y moves to 90
    const vert = computeDistributePatches(['rect_1', 'rect_2', 'rect_3'], store.getAllObjects(), DISTRIBUTIONS.VERTICAL);
    store.updateObjects(vert.patches);
    expect(store.getObject('rect_1').y).toBe(0);
    expect(store.getObject('rect_2').y).toBe(90);
    expect(store.getObject('rect_3').y).toBe(200);

    store.undo();
    expect(store.getObject('rect_2').y).toBe(60);
    store.undo();
    expect(store.getObject('rect_2').x).toBe(110);

    store.destroy();
  });

  it('supports 4-level z-order layering (front, back, forward, backward) with boundary checks', () => {
    const store = new DocStore('layer-test');
    const a = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_a', x: 0, y: 0, width: 40, height: 40 });
    const b = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_b', x: 10, y: 10, width: 40, height: 40 });
    const c = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_c', x: 20, y: 20, width: 40, height: 40 });
    const d = createBoardObject(OBJECT_TYPES.RECT, { id: 'obj_d', x: 30, y: 30, width: 40, height: 40 });
    store.addObjects([a, b, c, d], 'seed');
    store.stopCapturing();

    const getOrder = () => store.getAllObjects().map((o) => o.id);
    expect(getOrder()).toEqual(['obj_a', 'obj_b', 'obj_c', 'obj_d']);

    expect(store.moveLayer(['obj_a'], 'forward')).toBe(true);
    expect(getOrder()).toEqual(['obj_b', 'obj_a', 'obj_c', 'obj_d']);

    expect(store.moveLayer(['obj_b', 'obj_a'], 'forward')).toBe(true);
    expect(getOrder()).toEqual(['obj_c', 'obj_b', 'obj_a', 'obj_d']);

    expect(store.moveLayer(['obj_a'], 'backward')).toBe(true);
    // Moving 'obj_a' backward from index 2 moves it to index 1: ['obj_c', 'obj_a', 'obj_b', 'obj_d']
    expect(getOrder()).toEqual(['obj_c', 'obj_a', 'obj_b', 'obj_d']);

    expect(store.moveLayer(['obj_c'], 'backward')).toBe(false); // already at bottom
    expect(store.moveLayer(['obj_d'], 'forward')).toBe(false); // already at top

    expect(store.moveLayer(['obj_c'], 'front')).toBe(true);
    expect(getOrder()).toEqual(['obj_a', 'obj_b', 'obj_d', 'obj_c']);

    expect(store.moveLayer(['obj_c'], 'back')).toBe(true);
    expect(getOrder()).toEqual(['obj_c', 'obj_a', 'obj_b', 'obj_d']);

    store.undo();
    expect(getOrder()).toEqual(['obj_a', 'obj_b', 'obj_d', 'obj_c']);

    store.destroy();
  });

  it('filters and ranks Command Palette entries with fuzzy search and selection/read-only context', () => {
    const commands = buildCommandRegistry({ isMac: false });
    expect(commands.some((c) => c.id === 'tool:diamond')).toBe(true);
    expect(commands.some((c) => c.id === 'arrange:align-left')).toBe(true);
    expect(commands.some((c) => c.id === 'arrange:distribute-horizontal')).toBe(true);
    expect(commands.some((c) => c.id === 'view:toggle-theme')).toBe(true);
    expect(commands.some((c) => c.id === 'export:copy-png')).toBe(true);

    // Fuzzy score checks
    expect(fuzzyScoreText('align', 'Align Left')).toBeGreaterThan(fuzzyScoreText('algnl', 'Align Left'));
    expect(fuzzyScoreText('zzzz', 'Align Left')).toBe(-1);

    // Search "dark" prioritizes Toggle Dark / Light Mode
    const darkMatches = filterCommands(commands, 'dark', { objectCount: 2 });
    expect(darkMatches[0].id).toBe('view:toggle-theme');
    expect(darkMatches[0].enabled).toBe(true);

    // Search "algn" with 1 selected object marks Align commands disabled cleanly
    const alignOne = filterCommands(commands, 'align left', { selectedCount: 1, unlockedCount: 1 });
    expect(alignOne[0].id).toBe('arrange:align-left');
    expect(alignOne[0].enabled).toBe(false);

    // Search "distribute" with 3 unlocked objects enables distribution
    const distThree = filterCommands(commands, 'distribute', { selectedCount: 3, unlockedCount: 3 });
    expect(distThree.some((c) => c.id === 'arrange:distribute-horizontal' && c.enabled)).toBe(true);

    // Read-only disables mutating commands while preserving view/navigation
    const readOnlyPaste = filterCommands(commands, 'align left', {
      isReadOnly: true,
      selectedCount: 3,
      unlockedCount: 3,
    });
    expect(readOnlyPaste[0].enabled).toBe(false);
  });

  it('builds context-aware Context Menu items and computes CSP-safe viewport-clamped coordinates', () => {
    const emptyItems = buildContextMenuItems({ selectedCount: 0, objectCount: 2, theme: 'light' });
    expect(emptyItems.map((i) => i.id)).toEqual(
      expect.arrayContaining(['ctx:paste', 'ctx:select-all', 'ctx:zoom-fit', 'ctx:toggle-theme', 'ctx:command-palette']),
    );

    const singleItems = buildContextMenuItems({ selectedCount: 1, unlockedCount: 1 });
    expect(singleItems.some((i) => i.id === 'ctx:bring-forward')).toBe(true);
    expect(singleItems.some((i) => i.id === 'ctx:align-distribute')).toBe(false);

    const twoItems = buildContextMenuItems({ selectedCount: 2, unlockedCount: 2, canGroup: true });
    const twoAlign = twoItems.find((i) => i.id === 'ctx:align-distribute');
    expect(twoAlign).toBeDefined();
    expect(twoAlign.items.some((s) => s.id === 'ctx:align-left')).toBe(true);
    expect(twoAlign.items.some((s) => s.id === 'ctx:distribute-horizontal')).toBe(false);

    const threeItems = buildContextMenuItems({ selectedCount: 3, unlockedCount: 3, canUngroup: true });
    const threeAlign = threeItems.find((i) => i.id === 'ctx:align-distribute');
    expect(threeAlign.items.some((s) => s.id === 'ctx:distribute-horizontal')).toBe(true);
    expect(threeAlign.items.some((s) => s.id === 'ctx:distribute-vertical')).toBe(true);

    // Near bottom-right corner on desktop flips both axes and submenu direction cleanly
    const cornerPos = computeContextMenuPosition(1240, 740, { left: 0, top: 0, width: 1280, height: 768 });
    expect(cornerPos.flipX).toBe('true');
    expect(cornerPos.flipY).toBe('true');
    expect(cornerPos.subFlipX).toBe('true');
    expect(cornerPos.mobile).toBe('false');
    expect(Number(cornerPos.qx)).toBeLessThanOrEqual(25);
    expect(Number(cornerPos.qy)).toBeLessThanOrEqual(25);

    // Narrow mobile screen activates responsive bottom-sheet flag
    const mobilePos = computeContextMenuPosition(180, 300, { left: 0, top: 0, width: 390, height: 740 });
    expect(mobilePos.mobile).toBe('true');
  });

  it('maintains Strict CSP compliance (zero .style.*, zero style=, zero innerHTML) in Phase D files', () => {
    const files = [
      'src/objects/object-arrangement.js',
      'src/ui/command-palette.js',
      'src/ui/context-menu.js',
      'src/ui/workspace-shell.js',
      'src/tools/interaction-controller.js',
      'src/app/main.js',
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(content).not.toMatch(/\.style\./);
      expect(content).not.toMatch(/setAttribute\s*\(\s*['"]style['"]/);
      expect(content).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    }
  });
});
