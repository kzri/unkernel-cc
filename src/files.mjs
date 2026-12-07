// The work folder as the page sees it: an index of paths kept in step with the change notifications from the machine,
// and the rows of the tree drawn from it. No DOM here.

export const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// Folders that are usually large and rarely interesting start collapsed.
const HEAVY = new Set([".git", "node_modules", "target", "__pycache__", ".venv", "dist", "build"]);

export class FileIndex {
  #entries = new Map();   // path -> { type: "dir" | "file" | "symlink", size }
  #collapsed = new Set();
  #seen = new Set();      // folders whose initial open/closed state has been decided
  #files = 0;             // entries that are not folders
  #bytes = 0;             // their sizes added up

  // entries: [path, { type, data }] as stored; used once at start
  load(entries) { for (const [path, f] of entries) this.#put(path, f); }

  // One batch of changes: puts = [path, { type, data }], dels = paths that are gone (with everything under them).
  apply(puts, dels) {
    if (dels.length) { // one pass over what is known, however many paths are gone
      const gone = new Set(dels);
      for (const known of [...this.#entries.keys()]) {
        let hit = gone.has(known);
        for (let cut = known.lastIndexOf("/"); !hit && cut > 0; cut = known.lastIndexOf("/", cut - 1)) hit = gone.has(known.slice(0, cut));
        if (hit) this.#remove(known);
      }
    }
    for (const [path, f] of puts) this.#put(path, f);
  }
  #put(path, f) {
    this.#remove(path);
    const size = f.data?.byteLength ?? 0;
    this.#entries.set(path, { type: f.type, size });
    if (f.type !== "dir") this.#files++;
    this.#bytes += size;
  }
  #remove(path) {
    const entry = this.#entries.get(path);
    if (!entry) return;
    if (entry.type !== "dir") this.#files--;
    this.#bytes -= entry.size;
    this.#entries.delete(path);
  }

  get(path) { return this.#entries.get(path); }
  get fileCount() { return this.#files; }
  get totalBytes() { return this.#bytes; }

  toggle(path) { this.#collapsed.has(path) ? this.#collapsed.delete(path) : this.#collapsed.add(path); }

  // The visible rows, top to bottom: folders first, then names; children of collapsed folders are left out.
  rows() {
    const children = new Map(); // parent path -> [name, path, entry]
    for (const [path, entry] of this.#entries) {
      const cut = path.lastIndexOf("/");
      const parent = path.slice(0, cut) || "/";
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push([path.slice(cut + 1), path, entry]);
    }
    const rows = [];
    const walk = (dir, depth) => {
      const list = (children.get(dir) ?? []).sort((a, b) => (a[2].type === "dir") !== (b[2].type === "dir") ? (a[2].type === "dir" ? -1 : 1) : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
      for (const [name, path, entry] of list) {
        if (entry.type === "dir") {
          if (!this.#seen.has(path)) { this.#seen.add(path); if (HEAVY.has(name)) this.#collapsed.add(path); }
          const open = !this.#collapsed.has(path);
          rows.push({ path, name, depth, type: "dir", open });
          if (open) walk(path, depth + 1);
        } else rows.push({ path, name, depth, type: entry.type, size: entry.size });
      }
    };
    walk("/", 0);
    return rows;
  }
}
