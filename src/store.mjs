// What is kept in this browser. Every page opened from file:// shares the same storage.
//   - the contents of ~/work -> IndexedDB "unkernel-cc"
//   - the API key, when the user asks for it -> localStorage, unencrypted and readable by other local HTML files
//   - the sizes of the panels -> localStorage

const DB_NAME = "unkernel-cc";
const KEY_ITEM = "unkernel-cc:api-key";
const LAYOUT_ITEM = "unkernel-cc:layout";
const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

// The work folder: path -> { type: "dir" | "file" | "symlink", mode, data, target }
export class WorkStore {
  #db = null;
  #queue = Promise.resolve();
  #pending = 0;
  onState = () => {}; // called with "saving", "saved" or "failed"

  // Open the store and return everything in it as [path, entry], parents first (key order).
  async open() {
    const opening = indexedDB.open(DB_NAME, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("work");
    this.#db = await request(opening);
    const store = this.#db.transaction("work").objectStore("work");
    const [paths, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
    return paths.map((path, i) => [path, values[i]]);
  }
  // Write one batch of changes. Batches are written one at a time, in the order they arrive.
  save(puts, dels) {
    this.#pending++;
    this.onState("saving");
    this.#queue = this.#queue.then(() => new Promise((resolve) => {
      const tx = this.#db.transaction("work", "readwrite");
      const store = tx.objectStore("work");
      for (const path of dels) { store.delete(path); store.delete(IDBKeyRange.bound(path + "/", path + "/\uffff")); }
      for (const [path, entry] of puts) store.put(entry, path);
      const settle = (ok) => { this.#pending--; if (!ok) console.error("Could not save the work folder:", tx.error); this.onState(!ok ? "failed" : this.#pending ? "saving" : "saved"); resolve(); };
      tx.oncomplete = () => settle(true);
      tx.onerror = tx.onabort = () => settle(false);
    }));
    return this.#queue;
  }
  // Resolves when everything handed to save() so far has been written.
  get settled() { return this.#queue; }
  async get(path) { await this.#queue; return request(this.#db.transaction("work").objectStore("work").get(path)); }
  async paths() { await this.#queue; return request(this.#db.transaction("work").objectStore("work").getAllKeys()); }
  async clear() {
    await this.#queue;
    await new Promise((resolve) => { const tx = this.#db.transaction("work", "readwrite"); tx.objectStore("work").clear(); tx.oncomplete = tx.onerror = resolve; });
  }
}

const item = (name) => ({
  get() { try { return localStorage.getItem(name) ?? ""; } catch { return ""; } },
  set(value) { try { localStorage.setItem(name, value); return true; } catch (err) { console.warn(`Could not save ${name}:`, err); return false; } },
  clear() { try { localStorage.removeItem(name); } catch { /* nothing to remove */ } },
});
export const savedKey = item(KEY_ITEM);
const layoutItem = item(LAYOUT_ITEM);
export const savedLayout = {
  get() { try { return JSON.parse(layoutItem.get() || "{}"); } catch { return {}; } },
  set(layout) { layoutItem.set(JSON.stringify(layout)); },
};
