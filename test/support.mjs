// Shared by the tests that boot a real machine under Node: the parts createMachine() needs, with a small empty disk
// in place of the 185 MB Claude Code disk (so these tests run without `npm run disk`).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bundledBoot, decodeKwsparse, fetchDistro, gunzipIfNeeded } from "unkernel";
import { buildImage } from "../src/lazy-disk.mjs";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
let parts = null;

export async function testParts() {
  if (parts) return parts;
  const kernel = new Uint8Array(readFileSync(root("node_modules/unkernel/dist/unkernel.wasm")));
  // The empty data disk that ships inside the kernel, repacked in our disk format.
  const template = decodeKwsparse(await gunzipIfNeeded(bundledBoot(await WebAssembly.compile(kernel)).datadisk));
  const blocks = template.indices.map((number, i) => [number, template.block(i)]);
  const disk = await buildImage({ size: template.size, blockSize: template.blockSize, blocks, meta: { claudeVersion: "0.0.0-test" } });
  const distro = new Uint8Array(readFileSync(await fetchDistro("alpine"))); // downloaded once (4 MB), then cached by unkernel
  return (parts = { kernel, distro, disk });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait until `probe()` returns something truthy.
export async function eventually(probe, { timeout = 10000, step = 20 } = {}) {
  const t = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - t > timeout) throw new Error("timed out waiting for " + probe.toString().slice(0, 120));
    await sleep(step);
  }
}
