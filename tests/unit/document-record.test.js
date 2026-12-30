import { describe, it, expect } from 'vitest';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  serializeBoardDocument,
  validateStoredRecord,
  summarizeStoredRecord,
} from '../../src/storage/document-record.js';

describe('document-record', () => {
  it('serializes allow-listed fields only and strips secrets or extra properties', () => {
    const rect = createBoardObject(OBJECT_TYPES.RECT, {
      id: 'rect_sec_01',
      x: 10,
      y: 20,
      width: 100,
      height: 50,
    });

    const record = serializeBoardDocument({
      id: 'board-alpha',
      title: '  Product Map  ',
      objects: [rect],
      revision: 3,
      createdAt: 1000,
      updatedAt: 2000,
      apiKey: 'should-never-be-stored',
      password: 'nope',
    });

    expect(record.apiKey).toBeUndefined();
    expect(record.password).toBeUndefined();
    expect(record.title).toBe('Product Map');
    expect(record.objectCount).toBe(1);
    expect(validateStoredRecord(record).valid).toBe(true);
    expect(summarizeStoredRecord(record)).toEqual({
      id: 'board-alpha',
      title: 'Product Map',
      objectCount: 1,
      createdAt: 1000,
      updatedAt: 2000,
      revision: 3,
    });
  });

  it('rejects incompatible schemas, invalid timestamps, duplicate IDs, and corrupted objects', () => {
    const valid = serializeBoardDocument({
      id: 'board-valid',
      title: 'Valid',
      objects: [
        createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_01', x: 0, y: 0, width: 50, height: 50 }),
      ],
      createdAt: 1000,
      updatedAt: 2000,
    });

    expect(validateStoredRecord(null).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, id: '../bad' }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, format: 'other' }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, schemaVersion: 99 }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, updatedAt: Number.NaN }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, objects: [valid.objects[0], valid.objects[0]] }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, objects: [{ id: 'bad', type: 'line', x: 0, y: 0 }] }).valid).toBe(false);
    expect(validateStoredRecord({ ...valid, yjsState: 'corrupt-string' }).valid).toBe(false);
  });
});
