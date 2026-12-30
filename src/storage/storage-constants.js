export const STORAGE_CONFIG = Object.freeze({
  dbName: 'nym-board-db',
  dbVersion: 1,
  stores: Object.freeze({
    documents: 'documents',
    snapshots: 'snapshots',
    meta: 'meta',
  }),
  autosaveDebounceMs: 350,
  maxSnapshotsPerBoard: 3,
});
