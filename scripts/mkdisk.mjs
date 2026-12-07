// Builds the disk with Claude Code on it: build/disk.bin, in the format of src/lazy-disk.mjs.
// Alpine is booted on unkernel in Node, and the image's own installer fetches Claude Code from the official download site.
// Then the machine is started the way the page starts it, with Claude Code at its input screen, and saved:
// build/snapshot.bin (src/snapshot.mjs). The page resumes that instead of starting Claude Code, which saves about 5 s.
//   npm run disk                              installs the default version (the one this was tested with)
//   CLAUDE_VERSION=2.1.340 npm run disk       installs another version
//   PACKAGES="bash git python3" npm run disk  chooses the Alpine packages to add (bash is required, see below)
//   SNAPSHOT=0 npm run disk                   leaves the snapshot out (the built HTML is about 90 MB smaller and starts cold)
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, fetchDistro, openDisk } from "unkernel";
import { buildImage } from "../src/lazy-disk.mjs";
import { createMachine, diskIdentity } from "../src/vm.mjs";

const VERSION = process.env.CLAUDE_VERSION || "2.1.337"; // the tested version. Skipping the first-run screens and the trust prompt may stop working with other versions
// Alpine packages to add. Claude Code's Bash tool needs bash (or zsh): with only BusyBox's sh it refuses to run any
// command ("No suitable shell found"). git is what a coding agent reaches for most often after that.
const PACKAGES = (process.env.PACKAGES ?? "bash git").split(/\s+/).filter(Boolean);
if (!PACKAGES.includes("bash")) PACKAGES.unshift("bash");
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(root("build"), { recursive: true });
const raw = root("build/disk.img"); // the working disk image (a 4 GiB sparse file, removed at the end)
const out = root("build/disk.bin");
const snapshotOut = root("build/snapshot.bin");
const buildId = randomBytes(8).toString("hex"); // ties the snapshot to this disk image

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

// ---- Start Claude Code as the page does, and save the machine ----
rmSync(snapshotOut, { force: true });
if (process.env.SNAPSHOT !== "0") {
  const file = await openDisk(raw);
  // The disk as the snapshot names it. The page gives its own disk (the image packed below) the same name.
  const state = { name: "claude code disk", identity: diskIdentity(buildId), gen: 1 };
  const disk = {
    size: file.size,
    read: (off, views) => file.read(off, views),
    write: (off, views) => file.write(off, views),
    flush: () => file.flush?.(),
    snapshotState: () => state,
    snapshotSeal: () => ({ state, done: Promise.resolve(file.flush?.()) }),
  };
  const machine = await createMachine({ kernel: new Uint8Array(wasm), distro: new Uint8Array(readFileSync(await fetchDistro("alpine"))), disk });
  let stateMB = 0;
  const snapshot = await machine.snapshot({ buildId, deflate: async (bytes) => { stateMB += bytes.length / 1e6; return new Uint8Array(gzipSync(bytes, { level: 9 })); } });
  await file.flush?.();
  await file.close?.();
  writeFileSync(snapshotOut, snapshot);
  console.log(`build/snapshot.bin: Claude Code at its input screen, ${stateMB.toFixed(1)} MB packed into ${(snapshot.length / 1e6).toFixed(1)} MB`);
}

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
  size, blockSize: BLOCK, blocks, meta: { claudeVersion: VERSION, packages: PACKAGES, buildId },
  deflate: async (bytes) => new Uint8Array(gzipSync(bytes, { level: 9 })),
});
writeFileSync(out, image);
console.log(`build/disk.bin: Claude Code ${VERSION} + ${PACKAGES.join(", ")}, ${(blocks.length * BLOCK / 1e6).toFixed(1)} MB of content packed into ${(image.length / 1e6).toFixed(1)} MB`);
process.exit(0);
