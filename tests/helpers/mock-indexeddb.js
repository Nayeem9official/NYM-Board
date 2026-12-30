/**
 * Lightweight in-memory IndexedDB shim for Vitest unit tests.
 * Supports database versioning, onupgradeneeded, object stores, indexes,
 * async transaction completion, and injectable error simulation (e.g. QuotaExceededError).
 */
class MockDOMStringList extends Array {
  contains(name) {
    return this.includes(name);
  }
}

class MockRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class MockObjectStore {
  constructor(backing, tx) {
    this._backing = backing;
    this._tx = tx;
  }

  _schedule(fn) {
    const req = new MockRequest();
    this._tx._enqueue(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        this._tx.error = err;
        req.onerror?.({ target: req });
        this._tx._fail(err);
      }
    });
    return req;
  }

  get(key) {
    return this._schedule(() => {
      const value = this._backing.records.get(key);
      return value === undefined ? undefined : structuredClone(value);
    });
  }

  getAll() {
    return this._schedule(() =>
      Array.from(this._backing.records.values(), (value) => structuredClone(value)),
    );
  }

  put(record) {
    return this._schedule(() => {
      if (this._tx._db._env.injectWriteError) {
        throw this._tx._db._env.injectWriteError;
      }
      const key = record[this._backing.keyPath];
      this._backing.records.set(key, structuredClone(record));
      return key;
    });
  }

  delete(key) {
    return this._schedule(() => {
      if (this._tx._db._env.injectWriteError) {
        throw this._tx._db._env.injectWriteError;
      }
      this._backing.records.delete(key);
      return undefined;
    });
  }

  index(indexName) {
    const meta = this._backing.indexes.get(indexName);
    if (!meta) {
      throw new Error(`Index "${indexName}" does not exist.`);
    }
    return {
      getAll: (matchValue) =>
        this._schedule(() =>
          Array.from(this._backing.records.values())
            .filter((record) => record[meta.keyPath] === matchValue)
            .map((value) => structuredClone(value)),
        ),
    };
  }

  createIndex(name, keyPath, options = {}) {
    this._backing.indexes.set(name, { keyPath, options });
  }
}

class MockTransaction {
  constructor(db, storeNames, mode) {
    this._db = db;
    this.storeNames = storeNames;
    this.mode = mode;
    this.error = null;
    this.oncomplete = null;
    this.onabort = null;
    this.onerror = null;
    this._queue = [];
    this._failed = false;
    this._scheduled = false;
  }

  objectStore(name) {
    const backing = this._db._backing.stores.get(name);
    if (!backing) {
      throw new Error(`Object store "${name}" does not exist.`);
    }
    return new MockObjectStore(backing, this);
  }

  _enqueue(task) {
    this._queue.push(task);
    if (!this._scheduled) {
      this._scheduled = true;
      queueMicrotask(() => this._drain());
    }
  }

  _drain() {
    while (this._queue.length > 0 && !this._failed) {
      const task = this._queue.shift();
      task();
    }
    if (!this._failed) {
      this.oncomplete?.({ target: this });
    }
  }

  _fail(error) {
    if (this._failed) return;
    this._failed = true;
    this.error = error;
    this.onerror?.({ target: this });
    this.onabort?.({ target: this });
  }
}

class MockDatabase {
  constructor(backing, env) {
    this._backing = backing;
    this._env = env;
    this.onversionchange = null;
    this.closed = false;
  }

  get version() {
    return this._backing.version;
  }

  get objectStoreNames() {
    return new MockDOMStringList(...this._backing.stores.keys());
  }

  createObjectStore(name, { keyPath }) {
    const storeBacking = { keyPath, records: new Map(), indexes: new Map() };
    this._backing.stores.set(name, storeBacking);
    return new MockObjectStore(storeBacking, { _enqueue: () => {}, _db: this, _fail: () => {} });
  }

  transaction(storeNames, mode = 'readonly') {
    if (this.closed) {
      throw new Error('InvalidStateError: Database connection is closed.');
    }
    return new MockTransaction(this, storeNames, mode);
  }

  close() {
    this.closed = true;
  }
}

export function createMockIndexedDB() {
  const databases = new Map();
  const env = {
    injectWriteError: null,
    injectOpenError: null,
    putDelayMs: 0,
  };

  const factory = {
    _env: env,
    _databases: databases,
    open(name, version = 1) {
      const req = new MockRequest();
      req.onupgradeneeded = null;
      req.onblocked = null;
      req.transaction = null;

      queueMicrotask(() => {
        if (env.injectOpenError) {
          req.error = env.injectOpenError;
          req.onerror?.({ target: req });
          return;
        }

        let backing = databases.get(name);
        const oldVersion = backing ? backing.version : 0;
        if (!backing) {
          backing = { name, version: 0, stores: new Map() };
          databases.set(name, backing);
        }

        const db = new MockDatabase(backing, env);
        req.result = db;

        if (version > oldVersion) {
          backing.version = version;
          req.onupgradeneeded?.({ oldVersion, newVersion: version, target: req });
        }

        req.onsuccess?.({ target: req });
      });

      return req;
    },
  };

  return factory;
}
