import { describe, it, expect } from 'vitest';
import {
  TEMPLATE_PRESETS,
  instantiateTemplate,
  createSampleArchitectureObjects,
} from '../../src/templates/presets.js';
import { TEMPLATE_METADATA } from '../../src/templates/preset-metadata.js';
import { validateBoardObject } from '../../src/utils/validation.js';
import { getObjectBounds } from '../../src/objects/object-geometry.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import { DocStore } from '../../src/collaboration/doc-store.js';

const EXPECTED_IDS = [
  'system-architecture',
  'software-flowchart',
  'kanban-board',
  'mind-map',
  'user-journey',
  'database-erd',
];

describe('Built-in Offline Template Library', () => {
  it('exposes all 6 required presets with CSP-safe vector preview metadata', () => {
    expect(TEMPLATE_PRESETS.map((t) => t.id)).toEqual(EXPECTED_IDS);

    for (const preset of TEMPLATE_PRESETS) {
      expect(preset.title.trim().length).toBeGreaterThan(2);
      expect(preset.category.trim().length).toBeGreaterThan(1);
      expect(preset.description.trim().length).toBeGreaterThan(5);
      expect(Array.isArray(preset.preview)).toBe(true);
      expect(preset.preview.length).toBeGreaterThan(0);

      for (const [tag, attrs] of preset.preview) {
        expect(['rect', 'ellipse', 'line', 'polygon', 'circle', 'path', 'polyline']).toContain(tag);
        expect(attrs).not.toHaveProperty('style');
      }
    }
  });

  it('validates every preset into schema-compliant Yjs canvas elements with valid anchors', () => {
    for (const preset of TEMPLATE_PRESETS) {
      const result = instantiateTemplate(preset.id, { centerX: 500, centerY: -200 });
      expect(result).toBeTruthy();
      expect(result.preset.id).toBe(preset.id);
      expect(result.objects.length).toBeGreaterThan(4);

      const ids = new Set();
      for (const obj of result.objects) {
        const check = validateBoardObject(obj);
        expect(check, `${preset.id}:${obj.id} -> ${check.reason || ''}`).toEqual({ valid: true });
        expect(ids.has(obj.id)).toBe(false);
        ids.add(obj.id);
      }

      // Every bound arrow anchor references a real object inside the instantiated template
      for (const obj of result.objects) {
        if (obj.type === OBJECT_TYPES.ARROW || obj.type === OBJECT_TYPES.LINE) {
          if (obj.startAnchor) {
            expect(ids.has(obj.startAnchor.objectId)).toBe(true);
          }
          if (obj.endAnchor) {
            expect(ids.has(obj.endAnchor.objectId)).toBe(true);
          }
        }
      }

      // Bounding box center matches requested viewport center
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const obj of result.objects) {
        const b = getObjectBounds(obj);
        minX = Math.min(minX, b.minX);
        minY = Math.min(minY, b.minY);
        maxX = Math.max(maxX, b.maxX);
        maxY = Math.max(maxY, b.maxY);
      }
      expect(Math.abs((minX + maxX) / 2 - 500)).toBeLessThanOrEqual(2);
      expect(Math.abs((minY + maxY) / 2 - -200)).toBeLessThanOrEqual(2);
    }
  });

  it('inserts templates non-destructively in a single Y.UndoManager transaction with unique IDs on repeat', () => {
    const store = new DocStore('tpl-room-1');
    const existing = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'existing_note_1',
      x: -400,
      y: -300,
      text: 'Keep me',
    });
    store.addObject(existing);

    const first = instantiateTemplate('kanban-board', { centerX: 100, centerY: 100 });
    expect(first).toBeTruthy();
    const firstIds = new Set(first.objects.map((o) => o.id));

    // Kanban must contain all 4 column frames + sample sticky notes
    const frames = first.objects.filter((o) => o.type === OBJECT_TYPES.FRAME);
    expect(frames.map((f) => f.label)).toEqual(['Backlog', 'In Progress', 'Review', 'Done']);
    expect(first.objects.filter((o) => o.type === OBJECT_TYPES.STICKY).length).toBeGreaterThanOrEqual(4);

    store.addObjects(first.objects);
    expect(store.getObjectCount()).toBe(1 + first.objects.length);
    expect(store.getObject(existing.id).text).toBe('Keep me');

    // Single undo removes entire template while preserving pre-existing board objects
    store.undo();
    expect(store.getAllObjects().map((o) => o.id)).toEqual([existing.id]);

    // Single redo restores entire template cleanly
    store.redo();
    expect(store.getObjectCount()).toBe(1 + first.objects.length);

    // Second insertion generates fresh non-colliding IDs
    const second = instantiateTemplate('kanban-board', { centerX: 600, centerY: 600 });
    for (const obj of second.objects) {
      expect(firstIds.has(obj.id)).toBe(false);
    }

    // Unknown template returns null safely
    expect(instantiateTemplate('does-not-exist')).toBeNull();

    store.destroy();
  });

  it('builds 1-click Sample Architecture with Frame, Shapes, Diamond, Elbow Connectors, Sticky Notes, and 1-step Undo', () => {
    expect(TEMPLATE_METADATA.map((m) => m.id)).toEqual(TEMPLATE_PRESETS.map((p) => p.id));

    const objects = createSampleArchitectureObjects({ centerX: 0, centerY: 0 });
    expect(objects.length).toBeGreaterThanOrEqual(10);

    const ids = new Set();
    for (const obj of objects) {
      expect(validateBoardObject(obj), `${obj.id}`).toEqual({ valid: true });
      ids.add(obj.id);
    }

    expect(objects.some((o) => o.type === OBJECT_TYPES.FRAME)).toBe(true);
    expect(objects.some((o) => o.type === OBJECT_TYPES.RECT && Boolean(o.text))).toBe(true);
    expect(objects.some((o) => o.type === OBJECT_TYPES.DIAMOND)).toBe(true);
    expect(objects.some((o) => o.type === OBJECT_TYPES.STICKY)).toBe(true);

    const elbows = objects.filter((o) => o.type === OBJECT_TYPES.ARROW && o.routing === 'elbow');
    expect(elbows.length).toBeGreaterThanOrEqual(3);
    for (const arrow of elbows) {
      expect(ids.has(arrow.startAnchor?.objectId)).toBe(true);
      expect(ids.has(arrow.endAnchor?.objectId)).toBe(true);
    }

    const store = new DocStore('sample-arch-room');
    store.addObjects(objects);
    expect(store.getObjectCount()).toBe(objects.length);
    expect(store.canUndo()).toBe(true);
    store.undo();
    expect(store.getObjectCount()).toBe(0);
    store.redo();
    expect(store.getObjectCount()).toBe(objects.length);
    store.destroy();
  });
});
