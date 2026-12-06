import assert from "node:assert/strict";
import { test } from "node:test";
import { buildImage, gunzip, LazyDisk, parseImage } from "../src/lazy-disk.mjs";

const BLOCK = 4096;
// A small pseudo-random generator, so that failures can be reproduced.
const rng = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);

// A sparse disk: `count` blocks with content scattered over `total` blocks, and the same content as one flat array.
async function fixture({ total = 600, count = 200, chunkBlocks = 16, seed = 1 } = {}) {
  const random = rng(seed);
  const numbers = new Set();
  while (numbers.size < count) numbers.add(Math.floor(random() * total));
  const flat = new Uint8Array(total * BLOCK);
  const blocks = [...numbers].sort((a, b) => a - b).map((n) => {
    const data = new Uint8Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) data[i] = 1 + Math.floor(random() * 255); // never zero, so a missed block shows
    flat.set(data, n * BLOCK);
    return [n, data];
  });
  const bytes = await buildImage({ size: total * BLOCK, blocks, chunkBlocks, meta: { note: "test" } });
  return { bytes, flat, random };
}
const readAll = async (disk, off, sizes) => { const views = sizes.map((n) => new Uint8Array(n)); await disk.read(off, views); return views; };

test("parseImage reads back what buildImage wrote", async () => {
  const { bytes } = await fixture({ total: 100, count: 40, chunkBlocks: 16 });
  const image = parseImage(bytes);
  assert.equal(image.size, 100 * BLOCK);
  assert.equal(image.blocks, 40);
  assert.equal(image.chunkSizes.length, 3); // 16 + 16 + 8 blocks
  assert.equal(image.note, "test");
  assert.equal((await gunzip(bytes.subarray(image.chunkOffsets[2], image.chunkOffsets[2] + image.chunkSizes[2]))).length, 8 * BLOCK);
  assert.throws(() => parseImage(new Uint8Array(64)), /bad magic/);
  assert.throws(() => parseImage(bytes.subarray(0, bytes.length - 1)), /header describes/);
});

test("reads return the original content at any offset and length, zeros where there is none", async () => {
  const { bytes, flat, random } = await fixture();
  const disk = new LazyDisk(parseImage(bytes));
  for (let i = 0; i < 300; i++) {
    const off = Math.floor(random() * (flat.length - 70000));
    const sizes = [1 + Math.floor(random() * 30000), Math.floor(random() * 9000), 1 + Math.floor(random() * 30000)]; // several views, one of them possibly empty
    let at = off;
    for (const view of await readAll(disk, off, sizes)) { assert.deepEqual(view, flat.subarray(at, at + view.length), `read at ${off}`); at += view.length; }
  }
});

test("only the chunks that are read get inflated", async () => {
  const { bytes } = await fixture({ total: 4000, count: 1600, chunkBlocks: 16 });
  const disk = new LazyDisk(parseImage(bytes), { readAhead: 0 });
  assert.equal(disk.stats.chunksInflated, 0);
  await readAll(disk, 0, [BLOCK * 40]);
  const first = disk.stats.chunksInflated;
  assert.ok(first >= 1 && first <= 2, `the first 40 blocks span one or two chunks, inflated ${first}`);
  await readAll(disk, 0, [BLOCK * 40]);                 // the same range again: nothing new, and no waiting
  assert.equal(disk.stats.chunksInflated, first);
  assert.equal(disk.stats.waits, 1);
  assert.ok(disk.chunkCount === 100 && disk.stats.chunksInflated < 5);
});

test("read-ahead inflates the following chunks without the read waiting for them", async () => {
  const { bytes } = await fixture({ total: 1600, count: 1600, chunkBlocks: 16 }); // every block has content
  const disk = new LazyDisk(parseImage(bytes), { readAhead: 3 });
  await readAll(disk, 0, [BLOCK]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(disk.stats.chunksInflated, 4);
  await readAll(disk, 16 * BLOCK, [BLOCK * 16]);        // the next chunk is there already
  assert.equal(disk.stats.waits, 1);
});

test("concurrent reads of the same chunk inflate it once", async () => {
  const { bytes, flat } = await fixture();
  let inflations = 0;
  const disk = new LazyDisk(parseImage(bytes), { readAhead: 0, inflate: (b) => { inflations++; return gunzip(b); } });
  const image = parseImage(bytes);
  const off = image.indices[0] * BLOCK;
  const results = await Promise.all([readAll(disk, off, [100]), readAll(disk, off + 50, [100]), readAll(disk, off, [BLOCK])]);
  assert.equal(inflations, 1);
  assert.deepEqual(results[2][0], flat.subarray(off, off + BLOCK));
});

test("writes are kept in an overlay and read back; the image is left alone", async () => {
  const { bytes, flat, random } = await fixture();
  const original = bytes.slice();
  const disk = new LazyDisk(parseImage(bytes));
  const model = flat.slice();
  for (let i = 0; i < 300; i++) {
    const off = Math.floor(random() * (model.length - 40000));
    if (random() < 0.5) {
      const sizes = [1 + Math.floor(random() * 20000), 1 + Math.floor(random() * 9000)];
      const views = sizes.map((n) => { const v = new Uint8Array(n); for (let k = 0; k < n; k++) v[k] = Math.floor(random() * 256); return v; });
      await disk.write(off, views);
      let at = off; for (const v of views) { model.set(v, at); at += v.length; }
    } else {
      const [view] = await readAll(disk, off, [1 + Math.floor(random() * 30000)]);
      assert.deepEqual(view, model.subarray(off, off + view.length), `read at ${off} after writes`);
    }
  }
  const [everything] = await readAll(disk, 0, [model.length]);
  assert.deepEqual(everything, model);
  assert.deepEqual(bytes, original);
});

test("a write that covers whole blocks does not inflate anything", async () => {
  const { bytes } = await fixture();
  const disk = new LazyDisk(parseImage(bytes), { readAhead: 0 });
  await disk.write(8 * BLOCK, [new Uint8Array(BLOCK * 5).fill(7)]);
  assert.equal(disk.stats.chunksInflated, 0);
  const [view] = await readAll(disk, 8 * BLOCK, [BLOCK * 5]);
  assert.ok(view.every((x) => x === 7));
  assert.equal(disk.stats.chunksInflated, 0); // overlaid blocks are read without touching the image
});

test("buildImage rejects blocks out of order or of the wrong size", async () => {
  const block = new Uint8Array(BLOCK).fill(1);
  await assert.rejects(buildImage({ size: 10 * BLOCK, blocks: [[3, block], [2, block]] }), /ascending/);
  await assert.rejects(buildImage({ size: 10 * BLOCK, blocks: [[1, new Uint8Array(10)]] }), /expected 4096/);
});
