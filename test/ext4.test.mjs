import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bundledBoot, decodeKwsparse, gunzipIfNeeded } from "unkernel";
import { staleBlocks } from "../scripts/ext4.mjs";

// The empty data disk that ships inside the kernel: an ext4 file system, never mounted.
const kernel = readFileSync(fileURLToPath(new URL("../node_modules/unkernel/dist/unkernel.wasm", import.meta.url)));
const template = decodeKwsparse(await gunzipIfNeeded(bundledBoot(await WebAssembly.compile(kernel)).datadisk));
const disk = () => new Map(template.indices.map((number, i) => [number, template.block(i).slice()]));
const reader = (blocks) => (number) => blocks.get(number);
const u32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(at, true);
const SUPER = 1024, PER_GROUP = 32768;
// A block of group `g` that its bitmap counts as free (or as in use), and that has no content yet.
const pick = (blocks, g, inUse) => {
  const descriptor = blocks.get(1).subarray(g * 64, g * 64 + 64);
  const bitmap = blocks.get(u32(descriptor, 0)) ?? new Uint8Array(4096);
  for (let i = PER_GROUP - 1; i > 0; i--) if (!!(bitmap[i >> 3] & (1 << (i & 7))) === inUse && !blocks.has(g * PER_GROUP + i)) return g * PER_GROUP + i;
  return -1;
};

test("the bundled data disk is understood, and nothing in use is called stale", () => {
  const blocks = disk();
  const { stale, reason } = staleBlocks(reader(blocks));
  assert.equal(reason, "");
  assert.equal(u32(blocks.get(0), SUPER + 0x38) & 0xffff, 0xef53);
  assert.ok(!stale.includes(0) && !stale.includes(1), "the superblock and the group descriptors stay");
});

test("content in a block that the bitmap counts as free is stale; in a block in use it is not", () => {
  const blocks = disk();
  const before = new Set(staleBlocks(reader(blocks)).stale);
  const free = pick(blocks, 0, false), used = pick(blocks, 0, true);
  assert.ok(free > 0, "group 0 has a free block");
  blocks.set(free, new Uint8Array(4096).fill(7));
  if (used > 0) blocks.set(used, new Uint8Array(4096).fill(7));
  const after = staleBlocks(reader(blocks)).stale;
  assert.ok(after.includes(free));
  assert.ok(used < 0 || !after.includes(used));
  assert.deepEqual(after.filter((n) => !before.has(n)), [free]);
});

test("a group whose bitmap is not in use is left alone", () => {
  const blocks = disk();
  const groups = Math.ceil(u32(blocks.get(0), SUPER + 0x04) / PER_GROUP);
  const g = [...Array(groups).keys()].find((n) => blocks.get(1 + Math.floor(n * 64 / 4096))[(n * 64) % 4096 + 0x12] & 0x2);
  if (g === undefined) return; // every bitmap is in use on this disk
  const number = g * PER_GROUP + 4321;
  blocks.set(number, new Uint8Array(4096).fill(7));
  assert.ok(!staleBlocks(reader(blocks)).stale.includes(number));
});

test("a file system that was not unmounted cleanly is not touched", () => {
  const blocks = disk();
  const first = blocks.get(0);
  first[SUPER + 0x60] |= 0x4; // "needs recovery": the journal has to be replayed
  blocks.set(pick(blocks, 0, false), new Uint8Array(4096).fill(7));
  assert.deepEqual(staleBlocks(reader(blocks)), { stale: [], reason: "not unmounted cleanly" });
});

test("anything else is not touched either", () => {
  assert.match(staleBlocks(() => undefined).reason, /no first block/);
  assert.match(staleBlocks((n) => (n === 0 ? new Uint8Array(4096) : undefined)).reason, /not an ext file system/);
  const blocks = disk();
  blocks.get(0)[SUPER + 0x65] |= 0x2; // bigalloc: the bitmaps count clusters, not blocks
  assert.match(staleBlocks(reader(blocks)).reason, /bigalloc/);
});
