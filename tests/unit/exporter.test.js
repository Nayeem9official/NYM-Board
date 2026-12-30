import { describe, it, expect } from 'vitest';
import { DocStore } from '../../src/collaboration/doc-store.js';
import { createBoardObject, OBJECT_TYPES } from '../../src/objects/document-schema.js';
import {
  exportDocumentToJson,
  parseAndValidateImportJson,
  importJsonIntoDocStore,
} from '../../src/canvas/exporter.js';

describe('exporter JSON validation and round-trip', () => {
  it('exports valid envelope and imports it back cleanly with undo support', () => {
    const source = new DocStore('export-room');
    source.setTitle('Architecture Diagram');
    source.addObject(createBoardObject(OBJECT_TYPES.RECT, { id: 'rect_01', x: 10, y: 20, width: 120, height: 80 }));
    source.addObject(createBoardObject(OBJECT_TYPES.ARROW, { id: 'arrow_01', x: 130, y: 60, x2: 240, y2: 60 }));
    source.addObject(createBoardObject(OBJECT_TYPES.STICKY, { id: 'sticky_01', x: 250, y: 20, text: 'Phase 2' }));

    const json = exportDocumentToJson(source);
    const target = new DocStore('import-room');
    target.addObject(createBoardObject(OBJECT_TYPES.ELLIPSE, { id: 'old_01', x: 0, y: 0, width: 50, height: 50 }));

    const result = importJsonIntoDocStore(json, target);
    expect(result).toMatchObject({ valid: true, count: 3, title: 'Architecture Diagram' });
    expect(target.getObjectCount()).toBe(3);
    expect(target.getTitle()).toBe('Architecture Diagram');
    expect(target.getObject('sticky_01')?.text).toBe('Phase 2');

    // Undo restores previous board contents
    target.undo();
    expect(target.getObjectCount()).toBe(1);
    expect(target.getObject('old_01')).not.toBeNull();

    source.destroy();
    target.destroy();
  });

  it('rejects malformed, wrong-format, future-schema, duplicate-id, and invalid objects', () => {
    expect(parseAndValidateImportJson('').valid).toBe(false);
    expect(parseAndValidateImportJson('{not json').valid).toBe(false);
    expect(parseAndValidateImportJson(JSON.stringify({ format: 'other', objects: [] })).valid).toBe(false);
    expect(parseAndValidateImportJson(JSON.stringify({ format: 'nym-board', schemaVersion: 99, objects: [] })).valid).toBe(false);

    const dupObj = createBoardObject(OBJECT_TYPES.RECT, { id: 'dup_01', x: 0, y: 0, width: 50, height: 50 });
    expect(
      parseAndValidateImportJson(JSON.stringify({ format: 'nym-board', schemaVersion: 1, objects: [dupObj, dupObj] })).valid,
    ).toBe(false);

    expect(
      parseAndValidateImportJson(
        JSON.stringify({
          format: 'nym-board',
          schemaVersion: 1,
          objects: [{ id: 'bad_line', type: 'line', x: 0, y: 0 }],
        }),
      ).valid,
    ).toBe(false);
  });
});
