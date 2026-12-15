// A disk image that is unpacked only where it is read.
//
// The Freehand disk is 169 MB unpacked, but a resumed session reads about 13 MB of it and a cold start about
// 90 MB. Unpacking the whole image up front costs time and that much memory. Here the image is stored as independently gzipped
// chunks, and a chunk is inflated the first time one of its blocks is read. Writes go to an overlay in memory, so
// the image itself is never changed (reloading the page gives the original disk back).
//
// Image layout (all integers little-endian):
//   8 bytes   "UKCCDSK1"
//   u32       length of the header
//   header    JSON: { size, blockSize, blocks, chunkBlocks, chunkSizes: [gzip byte length of each chunk], ...meta }
//   u32[n]    the block numbers that have content, ascending (every other block reads as zeros)
//   chunks    gzip streams, each holding the content of up to chunkBlocks consecutive listed blocks

const MAGIC = "UKCCDSK1";

// gzip / gunzip with the platform's streams (browsers, workers and Node all have them)
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
export const gzip = (bytes) => pipe(bytes, new CompressionStream("gzip"));
export const gunzip = (bytes) => pipe(bytes, new DecompressionStream("gzip"));

// Build an image. blocks: [blockNumber, Uint8Array(blockSize)] in ascending order; all-zero blocks should be left out.
export async function buildImage({ size, blockSize = 4096, blocks, chunkBlocks = 64, meta = {}, deflate = gzip }) {
  const indices = new Uint32Array(blocks.length);
  const chunks = [];
  for (let at = 0; at < blocks.length; at += chunkBlocks) {
    const part = blocks.slice(at, at + chunkBlocks);
    const raw = new Uint8Array(part.length * blockSize);
    part.forEach(([number, data], i) => {
      if (data.length !== blockSize) throw new Error(`block ${number} is ${data.length} bytes, expected ${blockSize}`);
      if (at + i && number <= indices[at + i - 1]) throw new Error("blocks must be in ascending order");
      indices[at + i] = number;
      raw.set(data, i * blockSize);
    });
    chunks.push(await deflate(raw));
  }
  const header = new TextEncoder().encode(JSON.stringify({ ...meta, size, blockSize, blocks: blocks.length, chunkBlocks, chunkSizes: chunks.map((c) => c.length) }));
  const out = new Uint8Array(12 + header.length + indices.byteLength + chunks.reduce((n, c) => n + c.length, 0));
  out.set(new TextEncoder().encode(MAGIC));
  new DataView(out.buffer).setUint32(8, header.length, true);
  let at = 12;
  out.set(header, at); at += header.length;
  out.set(new Uint8Array(indices.buffer), at); at += indices.byteLength;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// Read the header of an image. The result refers to `bytes` (nothing is copied or inflated).
export function parseImage(bytes) {
  if (new TextDecoder().decode(bytes.subarray(0, 8)) !== MAGIC) throw new Error("not a disk image (bad magic)");
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLength)));
  let at = 12 + headerLength;
  const indices = new Uint32Array(header.blocks);
  new Uint8Array(indices.buffer).set(bytes.subarray(at, at + header.blocks * 4)); // copied: the offset may not be aligned
  at += header.blocks * 4;
  const chunkOffsets = header.chunkSizes.map((length) => { const start = at; at += length; return start; });
  if (at !== bytes.length) throw new Error(`disk image is ${bytes.length} bytes, its header describes ${at}`);
  return { ...header, indices, chunkOffsets, bytes };
}

export class LazyDisk {
  #image; #inflate; #readAhead;
  #chunks;                 // per chunk: undefined (not inflated), a Promise (being inflated) or its Uint8Array
  #overlay = new Map();    // block number -> Uint8Array(blockSize): blocks the guest has written
  #last = -1;              // position of the block found last, to make runs of consecutive blocks cheap
  #identity; #gen = 1; #dirty = false; // for machine snapshots, see snapshotState()
  stats = { reads: 0, writes: 0, chunksInflated: 0, bytesInflated: 0, waits: 0 };

  // readAhead: how many following chunks to start inflating along with one that is needed. Measured on a cold
  // start of Claude Code, which this page ran first, it only inflated more (129 MB at 0, 179 MB at 8) without making
  // anything faster, so the default is 0.
  // identity: names the content of the image, for machine snapshots (see snapshotState()).
  constructor(image, { inflate = gunzip, readAhead = 0, identity = null } = {}) {
    this.#identity = identity;
    this.#image = image;
    this.#inflate = inflate;
    this.#readAhead = readAhead;
    this.#chunks = new Array(image.chunkSizes.length);
    this.size = image.size;
  }
  get chunkCount() { return this.#chunks.length; }

  // Position of block `number` among the blocks that have content, or -1.
  #find(number) {
    const idx = this.#image.indices;
    const next = this.#last + 1;
    if (next < idx.length && idx[next] === number) return (this.#last = next);
    let lo = 0, hi = idx.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (idx[mid] < number) lo = mid + 1; else if (idx[mid] > number) hi = mid - 1; else return (this.#last = mid);
    }
    return -1;
  }
  // Start inflating a chunk unless that has happened already. Returns a promise while it is not there yet.
  #want(c) {
    const have = this.#chunks[c];
    if (have) return have instanceof Uint8Array ? null : have;
    const { bytes, chunkOffsets, chunkSizes } = this.#image;
    return (this.#chunks[c] = this.#inflate(bytes.subarray(chunkOffsets[c], chunkOffsets[c] + chunkSizes[c])).then((data) => {
      this.stats.chunksInflated++; this.stats.bytesInflated += data.length;
      return (this.#chunks[c] = data);
    }));
  }
  // The chunks that blocks [first, last] need and that are not inflated yet (overlaid blocks need none).
  #missing(first, last, skipOverlaid) {
    const pending = [];
    for (let b = first; b <= last; b++) {
      if (skipOverlaid && this.#overlay.has(b)) continue;
      const p = this.#find(b);
      if (p < 0) continue;
      const c = Math.floor(p / this.#image.chunkBlocks);
      const wait = this.#want(c);
      if (wait && !pending.includes(wait)) {
        pending.push(wait);
        for (let k = 1; k <= this.#readAhead && c + k < this.#chunks.length; k++) this.#want(c + k); // the next chunks are likely to follow
      }
    }
    return pending;
  }
  // The current content of a block: written, original, or null for zeros. The chunk must be inflated.
  #block(b) {
    const written = this.#overlay.get(b);
    if (written) return written;
    const p = this.#find(b);
    if (p < 0) return null;
    const { blockSize, chunkBlocks } = this.#image;
    const at = (p % chunkBlocks) * blockSize;
    return this.#chunks[Math.floor(p / chunkBlocks)].subarray(at, at + blockSize);
  }

  read(off, views) {
    this.stats.reads++;
    const { blockSize } = this.#image;
    let length = 0;
    for (const v of views) length += v.length;
    if (!length) return;
    const pending = this.#missing(Math.floor(off / blockSize), Math.floor((off + length - 1) / blockSize), true);
    if (pending.length) { this.stats.waits++; return Promise.all(pending).then(() => this.#copyOut(off, views)); }
    this.#copyOut(off, views);
  }
  #copyOut(off, views) {
    const { blockSize } = this.#image;
    for (const view of views) {
      for (let done = 0; done < view.length; ) {
        const inBlock = (off + done) % blockSize;
        const n = Math.min(blockSize - inBlock, view.length - done);
        const data = this.#block(Math.floor((off + done) / blockSize));
        if (data) view.set(data.subarray(inBlock, inBlock + n), done); else view.fill(0, done, done + n);
        done += n;
      }
      off += view.length;
    }
  }

  write(off, views) {
    this.stats.writes++;
    if (!this.#dirty) { this.#dirty = true; this.#gen++; }
    const { blockSize } = this.#image;
    let length = 0;
    for (const v of views) length += v.length;
    if (!length) return;
    const first = Math.floor(off / blockSize), last = Math.floor((off + length - 1) / blockSize);
    // Only a block that is written in part needs its old content; that can only be the first and the last one.
    const pending = [];
    if (off % blockSize) pending.push(...this.#missing(first, first, true));
    if ((off + length) % blockSize && !(last === first && off % blockSize)) pending.push(...this.#missing(last, last, true));
    if (pending.length) { this.stats.waits++; return Promise.all(pending).then(() => this.#copyIn(off, views)); }
    this.#copyIn(off, views);
  }
  #copyIn(off, views) {
    const { blockSize } = this.#image;
    for (const view of views) {
      for (let done = 0; done < view.length; ) {
        const b = Math.floor((off + done) / blockSize);
        const inBlock = (off + done) % blockSize;
        const n = Math.min(blockSize - inBlock, view.length - done);
        let target = this.#overlay.get(b);
        if (!target) {
          target = new Uint8Array(blockSize);
          if (n < blockSize) { const old = this.#block(b); if (old) target.set(old); } // keep the rest of a block written in part
          this.#overlay.set(b, target);
        }
        target.set(view.subarray(done, done + n), inBlock);
        done += n;
      }
      off += view.length;
    }
  }
  // For unkernel's machine snapshots: which content this disk has. A snapshot can only be resumed on the content it
  // was taken on, which unkernel checks by comparing this. An untouched image is generation 1 of its identity; the
  // first write makes it another generation. (Writes live in memory only, so a snapshot taken after one could not
  // be resumed later; this page only resumes the one made at build time.)
  snapshotState() {
    if (!this.#identity) throw new Error("this disk image has no identity, so it cannot be part of a snapshot");
    return { name: "lazy disk", identity: this.#identity, gen: this.#gen };
  }
  snapshotSeal() { this.#dirty = false; return { state: this.snapshotState(), done: Promise.resolve() }; }
  flush() {} // nothing to make durable: writes live in memory
}
