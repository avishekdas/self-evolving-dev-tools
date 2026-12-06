import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_IDB_FILE_DB_NAME,
  DEFAULT_IDB_FILE_STORE_NAME,
  IndexedDbFileStore,
} from "../src/idb-file-store.js";
import type { VibeFileStore } from "../src/types.js";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function inspectObjectStoreKeyPath(
  idb: IDBFactory,
  dbName: string,
  storeName: string
): Promise<string | string[] | null> {
  return new Promise((resolve, reject) => {
    const req = idb.open(dbName);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IDB"));
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        resolve(store.keyPath);
      } finally {
        db.close();
      }
    };
  });
}

describe("IndexedDbFileStore", () => {
  it("implements VibeFileStore, persists files across instances sharing an IDBFactory, and sorts filenames ascending", async () => {
    const idb = new IDBFactory();
    const store1: VibeFileStore = new IndexedDbFileStore({ indexedDB: idb });

    expect(await store1.listFiles()).toEqual([]);

    const zeta = await store1.writeFile("zeta.txt", "last");
    const alpha = await store1.writeFile("  alpha.md  ", "first");
    const middle = await store1.writeFile("middle.json", '{"ok":true}');

    expect(zeta.filename).toBe("zeta.txt");
    expect(alpha.filename).toBe("alpha.md");
    expect(alpha.content).toBe("first");
    expect(typeof alpha.updatedAt).toBe("string");
    expect(middle.content).toBe('{"ok":true}');

    const listed1 = await store1.listFiles();
    expect(listed1.map((f) => f.filename)).toEqual([
      "alpha.md",
      "middle.json",
      "zeta.txt",
    ]);

    expect((await store1.readFile("middle.json"))?.content).toBe('{"ok":true}');
    expect((await store1.readFile("  alpha.md  "))?.content).toBe("first");
    expect(await store1.readFile("missing.txt")).toBeNull();

    // Verify IndexedDB object store uses keyPath: "filename"
    const keyPath = await inspectObjectStoreKeyPath(
      idb,
      DEFAULT_IDB_FILE_DB_NAME,
      DEFAULT_IDB_FILE_STORE_NAME
    );
    expect(keyPath).toBe("filename");

    // Close first store and verify persistence in a fresh instance sharing the same IDBFactory
    (store1 as IndexedDbFileStore).close();

    const store2 = new IndexedDbFileStore({ indexedDB: idb });
    const listed2 = await store2.listFiles();
    expect(listed2.map((f) => f.filename)).toEqual([
      "alpha.md",
      "middle.json",
      "zeta.txt",
    ]);
    expect((await store2.readFile("zeta.txt"))?.content).toBe("last");

    // Overwriting existing file replaces content without creating duplicate entries
    await store2.writeFile("alpha.md", "updated-first");
    const listedAfterOverwrite = await store2.listFiles();
    expect(listedAfterOverwrite).toHaveLength(3);
    expect((await store2.readFile("alpha.md"))?.content).toBe("updated-first");

    store2.close();
  });

  it("supports custom dbName and storeName", async () => {
    const idb = new IDBFactory();
    const store = new IndexedDbFileStore({
      indexedDB: idb,
      dbName: "custom-vibe-files",
      storeName: "user-docs",
    });

    await store.writeFile("readme.md", "# Hello");
    const keyPath = await inspectObjectStoreKeyPath(idb, "custom-vibe-files", "user-docs");
    expect(keyPath).toBe("filename");
    expect((await store.readFile("readme.md"))?.content).toBe("# Hello");
    store.close();
  });

  it("validates filenames with validateFilename rules on write, read, and delete", async () => {
    const idb = new IDBFactory();
    const store = new IndexedDbFileStore({ indexedDB: idb });

    await store.writeFile("safe.txt", "keep-me");

    const invalidNames = [
      "",
      "   ",
      "dir/file.txt",
      "dir\\file.txt",
      "../escape.txt",
      "..",
      ".",
      "foo..bar.txt",
      "bad\x00name.txt",
      "bad\nname.txt",
      "a".repeat(129),
    ];

    for (const invalid of invalidNames) {
      await expect(store.writeFile(invalid, "bad")).rejects.toThrow();
      expect(await store.readFile(invalid)).toBeNull();
      await expect(store.deleteFile(invalid)).resolves.toBeUndefined();
    }

    expect(await store.listFiles()).toHaveLength(1);
    expect((await store.readFile("safe.txt"))?.content).toBe("keep-me");
    store.close();
  });

  it("deletes files and persists deletion across new instances", async () => {
    const idb = new IDBFactory();
    const store1 = new IndexedDbFileStore({ indexedDB: idb });

    await store1.writeFile("one.txt", "1");
    await store1.writeFile("two.txt", "2");
    await store1.deleteFile("one.txt");
    await store1.deleteFile("does-not-exist.txt");

    expect(await store1.readFile("one.txt")).toBeNull();
    expect((await store1.listFiles()).map((f) => f.filename)).toEqual(["two.txt"]);
    store1.close();

    const store2 = new IndexedDbFileStore({ indexedDB: idb });
    expect(await store2.readFile("one.txt")).toBeNull();
    expect((await store2.listFiles()).map((f) => f.filename)).toEqual(["two.txt"]);
    store2.close();
  });

  it("falls back cleanly to LocalStorageFileStore when indexedDB is null or unavailable", async () => {
    const storage = createMemoryStorage();
    const store1 = new IndexedDbFileStore({
      indexedDB: null,
      fallbackStorage: storage,
      fallbackKey: "vibe-os:fallback-files",
    });

    await store1.writeFile("b.txt", "beta");
    await store1.writeFile("a.txt", "alpha");

    expect((await store1.listFiles()).map((f) => f.filename)).toEqual(["a.txt", "b.txt"]);
    expect((await store1.readFile("a.txt"))?.content).toBe("alpha");
    expect(storage.getItem("vibe-os:fallback-files")).not.toBeNull();

    await expect(store1.writeFile("../bad.txt", "nope")).rejects.toThrow();

    await store1.deleteFile("a.txt");
    expect(await store1.readFile("a.txt")).toBeNull();
    store1.close();

    // New fallback store reading from same Storage retains persisted files
    const store2 = new IndexedDbFileStore({
      indexedDB: null,
      fallbackStorage: storage,
      fallbackKey: "vibe-os:fallback-files",
    });
    expect((await store2.listFiles()).map((f) => f.filename)).toEqual(["b.txt"]);

    // Also works with fallbackStorage: null (in-memory LocalStorageFileStore)
    const memOnlyStore = new IndexedDbFileStore({
      indexedDB: null,
      fallbackStorage: null,
    });
    await memOnlyStore.writeFile("mem.txt", "in-memory");
    expect((await memOnlyStore.readFile("mem.txt"))?.content).toBe("in-memory");
    memOnlyStore.close();

    // Omitting indexedDB when globalThis.indexedDB is unavailable also falls back to fallbackStorage
    const desc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
    try {
      Object.defineProperty(globalThis, "indexedDB", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const defaultFallbackStore = new IndexedDbFileStore({
        fallbackStorage: storage,
        fallbackKey: "vibe-os:fallback-files",
      });
      expect((await defaultFallbackStore.listFiles()).map((f) => f.filename)).toEqual(["b.txt"]);
      defaultFallbackStore.close();
    } finally {
      if (desc) {
        Object.defineProperty(globalThis, "indexedDB", desc);
      } else {
        Reflect.deleteProperty(globalThis, "indexedDB");
      }
    }
  });

  it("handles repeated close() calls and transparently re-opens on subsequent operations", async () => {
    const idb = new IDBFactory();
    const store = new IndexedDbFileStore({ indexedDB: idb });

    await store.writeFile("note.txt", "v1");
    store.close();
    store.close();

    await store.writeFile("note.txt", "v2");
    expect((await store.readFile("note.txt"))?.content).toBe("v2");
    store.close();
  });
});
