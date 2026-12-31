export const STORAGE_CONFIG = Object.freeze({
  dbName: 'nym-board-db',
  dbVersion: 2,
  stores: Object.freeze({
    documents: 'documents',
    snapshots: 'snapshots',
    meta: 'meta',
    assets: 'assets',
  }),
  autosaveDebounceMs: 350,
  maxSnapshotsPerBoard: 3,
});
