import { describe, it, expect } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';

describe('DocStore (Yjs foundation)', () => {
  it('supports adding, updating, deleting, undoing, and redoing objects', () => {
    const store = new DocStore('test-room');
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_test_01',
      x: 10,
      y: 20,
      width: 100,
      height: 60,
    });

    store.addObject(rect);
    expect(store.getObjectCount()).toBe(1);
    expect(store.canUndo()).toBe(true);

    store.updateObject(rect.id, { x: 42 });
    expect(store.getObject(rect.id)?.x).toBe(42);

    store.deleteObject(rect.id);
    expect(store.getObjectCount()).toBe(0);

    store.undo();
    expect(store.getObjectCount()).toBe(1);

    store.redo();
    expect(store.getObjectCount()).toBe(0);

    store.destroy();
  });

  it('synchronizes binary updates cleanly between two Yjs DocStore instances', () => {
    const peerA = new DocStore('shared-room');
    const peerB = new DocStore('shared-room');

    const sticky = createBoardObject(OBJECT_TYPES.STICKY, {
      id: 'sticky_sync_01',
      x: 50,
      y: 80,
      text: 'Hello CRDT',
    });

    peerA.addObject(sticky);
    const update = peerA.encodeState();
    peerB.applyUpdate(update, 'remote');

    expect(peerB.getObjectCount()).toBe(1);
    expect(peerB.getObject('sticky_sync_01')?.text).toBe('Hello CRDT');

    // Applying duplicate update must remain idempotent
    peerB.applyUpdate(update, 'remote');
    expect(peerB.getObjectCount()).toBe(1);

    peerA.destroy();
    peerB.destroy();
  });

  it('batches multi-object updates and deletes into single undo steps', () => {
    const store = new DocStore('batch-room');
    const a = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_a', x: 0, y: 0, width: 50, height: 50 });
    const b = createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_b', x: 80, y: 0, width: 50, height: 50 });
    store.addObject(a);
    store.addObject(b);

    store.updateObjects([
      { id: a.id, patch: { x: 20 } },
      { id: b.id, patch: { x: 100 } },
    ]);
    expect(store.getObject(a.id)?.x).toBe(20);
    expect(store.getObject(b.id)?.x).toBe(100);

    store.undo();
    expect(store.getObject(a.id)?.x).toBe(0);
    expect(store.getObject(b.id)?.x).toBe(80);

    store.deleteObjects([a.id, b.id]);
    expect(store.getObjectCount()).toBe(0);

    store.undo();
    expect(store.getObjectCount()).toBe(2);

    store.destroy();
  });

  it('supports atomic batch addObjects, layer reordering, and clearObjects with undo', () => {
    const store = new DocStore('layer-room');
    const first = createBoardObject(OBJECT_TYPES.RECT, { id: 'layer_01', x: 0, y: 0, width: 40, height: 40 });
    const second = createBoardObject(OBJECT_TYPES.RECT, { id: 'layer_02', x: 10, y: 10, width: 40, height: 40 });
    const third = createBoardObject(OBJECT_TYPES.RECT, { id: 'layer_03', x: 20, y: 20, width: 40, height: 40 });

    store.addObjects([first, second, third]);
    expect(store.getAllObjects().map((o) => o.id)).toEqual(['layer_01', 'layer_02', 'layer_03']);

    expect(store.moveLayer(['layer_01'], 'front')).toBe(true);
    expect(store.getAllObjects().map((o) => o.id)).toEqual(['layer_02', 'layer_03', 'layer_01']);

    expect(store.moveLayer(['layer_01'], 'back')).toBe(true);
    expect(store.getAllObjects().map((o) => o.id)).toEqual(['layer_01', 'layer_02', 'layer_03']);

    expect(store.clearObjects()).toBe(3);
    expect(store.getObjectCount()).toBe(0);

    store.undo();
    expect(store.getObjectCount()).toBe(3);

    store.destroy();
  });
});
