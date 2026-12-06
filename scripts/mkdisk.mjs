// Builds the disk with Claude Code on it: build/disk.bin, in the format of src/lazy-disk.mjs.
// Alpine is booted on unkernel in Node, and the image's own installer fetches Claude Code from the official download site.
//   npm run disk                              installs the default version (the one this was tested with)
//   CLAUDE_VERSION=2.1.340 npm run disk       installs another version
//   PACKAGES="bash git python3" npm run disk  chooses the Alpine packages to add (bash is required, see below)
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, fetchDistro, openDisk } from "unkernel";
import { buildImage } from "../src/lazy-disk.mjs";

const VERSION = process.env.CLAUDE_VERSION || "2.1.337"; // the tested version. Skipping the first-run screens and the trust prompt may stop working with other versions
// Alpine packages to add. Claude Code's Bash tool needs bash (or zsh): with only BusyBox's sh it refuses to run any
// command ("No suitable shell found"). git is what a coding agent reaches for most often after that.
const PACKAGES = (process.env.PACKAGES ?? "bash git").split(/\s+/).filter(Boolean);
if (!PACKAGES.includes("bash")) PACKAGES.unshift("bash");
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(root("build"), { recursive: true });
const raw = root("build/disk.img"); // the working disk image (a 4 GiB sparse file, removed at the end)
const out = root("build/disk.bin");

// ---- Install Claude Code on an empty data disk ----
rmSync(raw, { force: true });
const wasm = readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"));
await createImageFromKwsparse(raw, bundledBoot(await WebAssembly.compile(wasm)).datadisk);
const vm = await createKernel({ distro: await fetchDistro("alpine"), disks: [await openDisk(raw)], net: directBackend(), memoryMiB: 2048 });
const sh = async (script, user) => {
  const r = await vm.exec("sh", ["-lc", script], { user, env: { KW_CLAUDE_VERSION: VERSION }, signal: AbortSignal.timeout(900_000) });
  console.log((r.stdout + r.stderr).trim());
  if (r.exitCode !== 0) throw new Error(`failed (${r.exitCode}): ${script}`);
};
await sh(`claude --version && claude --version | grep -F '${VERSION}'`, "user"); // install it, then check the version
await sh(`apk add --no-cache ${PACKAGES.join(" ")} >/dev/null && bash --version | head -1`, "root");
await sh("apk del zstd >/dev/null 2>&1; rm -rf /var/cache/apk/*; du -sh /home/user/.local", "root"); // zstd was only needed for the install
await vm.sync();
vm.write("poweroff\n");
await vm.exited;

// ---- Pack the blocks that have content ----
const size = statSync(raw).size, BLOCK = 4096, STEP = 4 << 20;
const fd = openSync(raw, "r"), buffer = Buffer.alloc(STEP), zero = Buffer.alloc(BLOCK), blocks = [];
for (let off = 0; off < size; off += STEP) {
  const n = readSync(fd, buffer, 0, STEP, off);
  for (let p = 0; p + BLOCK <= n; p += BLOCK) if (buffer.compare(zero, 0, BLOCK, p, p + BLOCK) !== 0) blocks.push([(off + p) / BLOCK, Uint8Array.prototype.slice.call(buffer, p, p + BLOCK)]);
}
closeSync(fd);
rmSync(raw);
const image = await buildImage({
  size, blockSize: BLOCK, blocks, meta: { claudeVersion: VERSION, packages: PACKAGES },
  deflate: async (bytes) => new Uint8Array(gzipSync(bytes, { level: 9 })),
});
writeFileSync(out, image);
console.log(`build/disk.bin: Claude Code ${VERSION} + ${PACKAGES.join(", ")}, ${(blocks.length * BLOCK / 1e6).toFixed(1)} MB of content packed into ${(image.length / 1e6).toFixed(1)} MB`);
process.exit(0);
