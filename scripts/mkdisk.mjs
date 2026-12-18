// Builds the disk with Pi on it (build/disk.bin, in the format of src/lazy-disk.mjs) and the saved machine
// (build/snapshot.bin, src/snapshot.mjs), in three steps:
//  1. Install. Alpine is booted on unkernel in Node, Node.js is added with apk, and npm installs Pi
//     (@earendil-works/pi-coding-agent) under ~/.local. The result is kept as build/install.img (a sparse file,
//     about 400 MB on disk) and is used again by later runs that ask for the same version and packages, so those
//     need no network.
//  2. Snapshot. The machine is started the way the page starts it; once Pi has answered one prompt and sits idle
//     at its input screen the machine is saved. The page resumes that instead of starting Pi, which saves the 9 s
//     of starting it and what the first prompt and the first keys cost on top (src/vm.mjs).
//  3. Pack. The blocks that have content, as the snapshot left them, are packed into build/disk.bin.
//   npm run disk                              installs the default version (the one this was tested with)
//   PI_VERSION=1.10.1 npm run disk            installs another version
//   PACKAGES="bash git python3" npm run disk  chooses the Alpine packages to add (nodejs and bash are required, see below)
//   SNAPSHOT=0 npm run disk                   leaves the snapshot out (the built HTML is about 47 MB smaller and starts cold)
//   REINSTALL=1 npm run disk                  installs again even if build/install.img fits
//   VERBOSE=1 npm run disk                    shows what the snapshot step is waiting for
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, fetchDistro, openDisk } from "unkernel";
import { buildImage } from "../src/lazy-disk.mjs";
import { staleBlocks } from "./ext4.mjs";
import { createMachine, diskIdentity } from "../src/vm.mjs";

const VERSION = process.env.PI_VERSION || "1.10.0"; // the tested version. Its settings (src/vm.mjs) may not fit other versions
const PACKAGE = "@earendil-works/pi-coding-agent";
// Alpine packages to add. Pi is a Node.js program, and its bash tool runs commands with bash. git is what a coding
// agent reaches for most often after that. Pi looks for fd and ripgrep (to complete file names and to search) and
// would download them when it finds none, which it cannot do here: it starts with a warning for each then.
const PACKAGES = (process.env.PACKAGES ?? "bash git fd ripgrep").split(/\s+/).filter(Boolean);
for (const needed of ["bash", "nodejs"]) if (!PACKAGES.includes(needed)) PACKAGES.unshift(needed);
const PREFIX = "/home/user/.local"; // npm's prefix: Pi goes to lib/node_modules under it, its command to bin (which is on the PATH)
// Files of the installed packages that nothing reads when Pi runs: source maps and TypeScript's declarations,
// 81 MB of the 172 MB that npm installs. TRIM=0 keeps them (and the blocks of deleted files, see below).
const LEFT_OUT = process.env.TRIM === "0" ? [] : ["*.map", "*.d.ts", "*.d.mts", "*.d.cts"];
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(root("build"), { recursive: true });
const installed = root("build/install.img"); // the disk right after the install (a 4 GiB sparse file); never written to again
const installedAs = root("build/install.json"); // what was installed on it
const out = root("build/disk.bin");
const snapshotOut = root("build/snapshot.bin");
const buildId = randomBytes(8).toString("hex"); // ties the snapshot to this disk image
const wasm = readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"));
const BLOCK = 4096;

// ---- 1. Install Pi on an empty data disk (unless that has been done) ----
const wanted = JSON.stringify({ piVersion: VERSION, without: LEFT_OUT, packages: PACKAGES, unkernel: JSON.parse(readFileSync(root("node_modules/unkernel/package.json"), "utf8")).version });
const have = existsSync(installed) && existsSync(installedAs) ? readFileSync(installedAs, "utf8") : "";
if (have === wanted && process.env.REINSTALL !== "1") {
  console.log(`build/install.img: Pi ${VERSION} + ${PACKAGES.join(", ")} is installed already (REINSTALL=1 installs it again)`);
} else {
  rmSync(installedAs, { force: true });
  rmSync(installed, { force: true });
  await createImageFromKwsparse(installed, bundledBoot(await WebAssembly.compile(wasm)).datadisk);
  const file = await openDisk(installed);
  const vm = await createKernel({ distro: await fetchDistro("alpine"), disks: [file], net: directBackend(), memoryMiB: 2048 });
  const sh = async (script, user) => {
    const r = await vm.exec("sh", ["-lc", script], { user, signal: AbortSignal.timeout(900_000) });
    console.log((r.stdout + r.stderr).trim());
    if (r.exitCode !== 0) throw new Error(`failed (${r.exitCode}): ${script}`);
  };
  // The guest knows Alpine's main repository only. fd, ripgrep and npm are in the community one, which is named
  // for these installs and not kept.
  const apk = `apk add --no-cache --repository "$(sed -n 's|/main$|/community|p' /etc/apk/repositories | head -1)"`;
  await sh(`${apk} ${PACKAGES.join(" ")} >/dev/null && node --version && bash --version | head -1`, "root");
  // npm is only needed for the install (12 MB), and there is no network in the page to use it with. What Pi
  // depends on is pinned by Pi itself; none of it has to be compiled.
  await sh(`${apk} npm >/dev/null && npm --version`, "root");
  await sh(`npm install --global --prefix ${PREFIX} --no-audit --no-fund --no-update-notifier --loglevel=error ${PACKAGE}@${VERSION}`, "user");
  if (LEFT_OUT.length) await sh(`find ${PREFIX}/lib/node_modules -type f \\( ${LEFT_OUT.map((name) => `-name '${name}'`).join(" -o ")} \\) -delete`, "user");
  await sh(`pi --version | grep -F '${VERSION}'`, "user");
  await sh(`apk del npm >/dev/null; rm -rf /var/cache/apk/* /home/user/.cache /home/user/.npm /root/.npm; du -sh ${PREFIX}/lib/node_modules /usr/bin/node`, "root");
  await vm.sync();
  vm.write("poweroff\n");
  await vm.exited;
  await file.flush?.();
  await file.close?.();
  writeFileSync(installedAs, wanted); // only now: an install that was cut short is not used again
}

// ---- Read the blocks that have content into memory ----
const size = statSync(installed).size;
const blocks = new Map(); // block number -> Uint8Array(BLOCK)
const zero = Buffer.alloc(BLOCK);
{
  const STEP = 4 << 20, fd = openSync(installed, "r"), buffer = Buffer.alloc(STEP);
  for (let off = 0; off < size; off += STEP) {
    const n = readSync(fd, buffer, 0, STEP, off);
    for (let p = 0; p + BLOCK <= n; p += BLOCK) if (buffer.compare(zero, 0, BLOCK, p, p + BLOCK) !== 0) blocks.set((off + p) / BLOCK, Uint8Array.prototype.slice.call(buffer, p, p + BLOCK));
  }
  closeSync(fd);
}

// What the install deleted again (downloads, pip) and the journal's log still have their content on the disk:
// leave those blocks out (scripts/ext4.mjs). TRIM=0 keeps them.
if (process.env.TRIM !== "0") {
  const { stale, reason } = staleBlocks((number) => blocks.get(number));
  for (const number of stale) blocks.delete(number);
  console.log(reason ? `build/install.img: every block is kept (${reason})` : `build/install.img: ${(stale.length * BLOCK / 1e6).toFixed(1)} MB in blocks that are no longer in use are left out, ${(blocks.size * BLOCK / 1e6).toFixed(1)} MB stay`);
}

// ---- 2. Start Pi as the page does, and save the machine ----
rmSync(snapshotOut, { force: true });
// The disk, held in memory; what the machine writes stays there and is packed below. The snapshot names it the
// way the page names its own disk (the image packed below), so the two are taken for the same disk.
const state = { name: "pi disk", identity: diskIdentity(buildId), gen: 1 };
const copy = (off, views, write) => {
  for (const view of views) {
    for (let done = 0; done < view.length; ) {
      const number = Math.floor((off + done) / BLOCK), inBlock = (off + done) % BLOCK;
      const n = Math.min(BLOCK - inBlock, view.length - done);
      let block = blocks.get(number);
      if (write) {
        if (!block) blocks.set(number, (block = new Uint8Array(BLOCK)));
        block.set(view.subarray(done, done + n), inBlock);
      } else if (block) view.set(block.subarray(inBlock, inBlock + n), done);
      else view.fill(0, done, done + n);
      done += n;
    }
    off += view.length;
  }
};
const disk = {
  size,
  read: (off, views) => copy(off, views, false),
  write: (off, views) => copy(off, views, true),
  flush() {},
  snapshotState: () => state,
  snapshotSeal: () => ({ state, done: Promise.resolve() }),
};
const machine = await createMachine({ kernel: new Uint8Array(wasm), distro: new Uint8Array(readFileSync(await fetchDistro("alpine"))), disk });
const found = await machine.exec("pi --version; sync");
if (!found.includes(VERSION)) throw new Error(`the disk does not have Pi ${VERSION} on it: ${found}`);
if (process.env.SNAPSHOT !== "0") {
  let stateMB = 0;
  const started = performance.now();
  const snapshot = await machine.snapshot({
    buildId, progress: process.env.VERBOSE ? (text) => console.log(`  ${text}`) : undefined,
    deflate: async (bytes) => { stateMB += bytes.length / 1e6; return new Uint8Array(gzipSync(bytes, { level: 9 })); },
  });
  writeFileSync(snapshotOut, snapshot);
  console.log(`build/snapshot.bin: Pi idle at its input screen, ${stateMB.toFixed(1)} MB packed into ${(snapshot.length / 1e6).toFixed(1)} MB (${((performance.now() - started) / 1000).toFixed(0)} s)`);
}

// ---- 3. Pack the blocks that have content ----
const content = [...blocks].filter(([, data]) => zero.compare(data) !== 0).sort((a, b) => a[0] - b[0]);
const image = await buildImage({
  size, blockSize: BLOCK, blocks: content, meta: { agentVersion: VERSION, packages: PACKAGES, buildId },
  deflate: async (bytes) => new Uint8Array(gzipSync(bytes, { level: 9 })),
});
writeFileSync(out, image);
console.log(`build/disk.bin: Pi ${VERSION} + ${PACKAGES.join(", ")}, ${(content.length * BLOCK / 1e6).toFixed(1)} MB of content packed into ${(image.length / 1e6).toFixed(1)} MB`);
process.exit(0);
