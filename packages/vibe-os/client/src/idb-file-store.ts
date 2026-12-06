import { LocalStorageFileStore, validateFilename } from "./file-store.js";
import type { VibeFileEntry, VibeFileStore } from "./types.js";

export const DEFAULT_IDB_FILE_DB_NAME = "vibe-os-files";
export const DEFAULT_IDB_FILE_STORE_NAME = "files";

export interface IndexedDbFileStoreOptions {
  indexedDB?: IDBFactory | null;
  dbName?: string;
  storeName?: string;
  fallbackStorage?: Storage | null;
  fallbackKey?: string;
}

function resolveDefaultIndexedDb(): IDBFactory | null {
  try {
    if (typeof globalThis !== "undefined" && "indexedDB" in globalThis) {
      return globalThis.indexedDB ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function isVibeFileEntry(value: unknown): value is VibeFileEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.filename === "string" &&
    typeof candidate.content === "string" &&
    typeof candidate.updatedAt === "string"
  );
}

function copyEntry(entry: VibeFileEntry): VibeFileEntry {
  return {
    filename: entry.filename,
    content: entry.content,
    updatedAt: entry.updatedAt,
  };
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

/**
 * Browser-persistent VibeFileStore backed by IndexedDB (`keyPath: "filename"`),
 * with automatic fallback to LocalStorageFileStore when IndexedDB is unavailable.
 */
export class IndexedDbFileStore implements VibeFileStore {
  private readonly idbFactory: IDBFactory | null;
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly fallbackStore: LocalStorageFileStore | null;

  private dbInstance: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private openEpoch = 0;

  constructor(options: IndexedDbFileStoreOptions = {}) {
    this.idbFactory =
      options.indexedDB === undefined ? resolveDefaultIndexedDb() : options.indexedDB;
    this.dbName = options.dbName ?? DEFAULT_IDB_FILE_DB_NAME;
    this.storeName = options.storeName ?? DEFAULT_IDB_FILE_STORE_NAME;
    this.fallbackStore =
      this.idbFactory === null
        ? new LocalStorageFileStore(options.fallbackStorage, options.fallbackKey)
        : null;
  }

  private openDatabase(): Promise<IDBDatabase> {
    if (this.dbInstance) {
      return Promise.resolve(this.dbInstance);
    }
    if (this.dbPromise) {
      return this.dbPromise;
    }
    if (!this.idbFactory) {
      return Promise.reject(new Error("IndexedDB is unavailable."));
    }

    const idb = this.idbFactory;
    const epoch = this.openEpoch;

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = idb.open(this.dbName, 1);
      } catch (err) {
        this.dbPromise = null;
        reject(err);
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: "filename" });
        }
      };

      req.onerror = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(req.error ?? new Error(`Failed to open IndexedDB "${this.dbName}".`));
      };

      req.onblocked = () => {
        if (this.dbPromise === promise) {
          this.dbPromise = null;
        }
        reject(new Error(`Opening IndexedDB "${this.dbName}" was blocked.`));
      };

      req.onsuccess = () => {
        const db = req.result;
        if (epoch !== this.openEpoch) {
          db.close();
          if (this.dbPromise === promise) {
            this.dbPromise = null;
          }
          reject(new Error("IndexedDbFileStore was closed while opening."));
          return;
        }
        db.onversionchange = () => {
          db.close();
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        db.onclose = () => {
          if (this.dbInstance === db) {
            this.dbInstance = null;
            this.dbPromise = null;
          }
        };
        this.dbInstance = db;
        resolve(db);
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  async listFiles(): Promise<VibeFileEntry[]> {
    if (this.fallbackStore) {
      return this.fallbackStore.listFiles();
    }

    const db = await this.openDatabase();
    const tx = db.transaction(this.storeName, "readonly");
    const store = tx.objectStore(this.storeName);
    const rawItems = await requestToPromise<unknown[]>(store.getAll());

    return rawItems
      .filter(isVibeFileEntry)
      .map(copyEntry)
      .sort((a, b) => a.filename.localeCompare(b.filename));
  }

  async readFile(filename: string): Promise<VibeFileEntry | null> {
    if (this.fallbackStore) {
      return this.fallbackStore.readFile(filename);
    }

    const validation = validateFilename(filename);
    if (!validation.ok) {
      return null;
    }

    const db = await this.openDatabase();
    const tx = db.transaction(this.storeName, "readonly");
    const store = tx.objectStore(this.storeName);
    const raw = await requestToPromise<unknown>(store.get(validation.normalized));

    return isVibeFileEntry(raw) ? copyEntry(raw) : null;
  }

  async writeFile(filename: string, content: string): Promise<VibeFileEntry> {
    if (this.fallbackStore) {
      return this.fallbackStore.writeFile(filename, content);
    }

    const validation = validateFilename(filename);
    if (!validation.ok) {
      throw new Error(validation.error);
    }

    const entry: VibeFileEntry = {
      filename: validation.normalized,
      content,
      updatedAt: new Date().toISOString(),
    };

    const db = await this.openDatabase();
    const tx = db.transaction(this.storeName, "readwrite");
    const done = txComplete(tx);
    tx.objectStore(this.storeName).put(entry);
    await done;

    return copyEntry(entry);
  }

  async deleteFile(filename: string): Promise<void> {
    if (this.fallbackStore) {
      this.fallbackStore.deleteFile(filename);
      return;
    }

    const validation = validateFilename(filename);
    if (!validation.ok) {
      return;
    }

    const db = await this.openDatabase();
    const tx = db.transaction(this.storeName, "readwrite");
    const done = txComplete(tx);
    tx.objectStore(this.storeName).delete(validation.normalized);
    await done;
  }

  close(): void {
    this.openEpoch += 1;
    if (this.dbInstance) {
      this.dbInstance.close();
      this.dbInstance = null;
    }
    this.dbPromise = null;
  }
}
