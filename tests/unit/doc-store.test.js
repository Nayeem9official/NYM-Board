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
});
