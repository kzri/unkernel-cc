// Builds the disk with Freehand on it (build/disk.bin, in the format of src/lazy-disk.mjs) and the saved machine
// (build/snapshot.bin, src/snapshot.mjs), in three steps:
//  1. Install. Alpine is booted on unkernel in Node, Python is added with apk, and pip installs Freehand
//     (freehand-ai on PyPI) into a Python environment of its own. The result is kept as build/install.img (a sparse
//     file, about 170 MB on disk) and is used again by later runs that ask for the same version and packages, so
//     those need no network.
//  2. Snapshot. The machine is started the way the page starts it; once Freehand sits idle at its input screen
//     the machine is saved. The page resumes that instead of starting Freehand, which saves about 15 s of starting it and loading its libraries.
//  3. Pack. The blocks that have content, as the snapshot left them, are packed into build/disk.bin.
//   npm run disk                              installs the default version (the one this was tested with)
//   FREEHAND_VERSION=0.1.6 npm run disk       installs another version
//   PACKAGES="bash git nodejs" npm run disk   chooses the Alpine packages to add (python3 and bash are required, see below)
//   SNAPSHOT=0 npm run disk                   leaves the snapshot out (the built HTML is about 80 MB smaller and starts cold)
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

const VERSION = process.env.FREEHAND_VERSION || "0.1.5"; // the tested version. Its settings (src/vm.mjs) may not fit other versions
// Alpine packages to add. Freehand is a Python program, and its one tool runs commands with bash (BusyBox's sh if
// there is none, which is not what a model expects). git is what a coding agent reaches for most often after that,
// and Freehand's /undo needs it.
const PACKAGES = (process.env.PACKAGES ?? "bash git").split(/\s+/).filter(Boolean);
for (const needed of ["bash", "python3"]) if (!PACKAGES.includes(needed)) PACKAGES.unshift(needed);
const HOME = "/home/user/.local/freehand"; // Freehand's own Python environment
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(root("build"), { recursive: true });
const installed = root("build/install.img"); // the disk right after the install (a 4 GiB sparse file); never written to again
const installedAs = root("build/install.json"); // what was installed on it
const out = root("build/disk.bin");
const snapshotOut = root("build/snapshot.bin");
const buildId = randomBytes(8).toString("hex"); // ties the snapshot to this disk image
const wasm = readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"));
const BLOCK = 4096;
const launcher = readFileSync(root("scripts/freehand-launch.py"), "utf8");

// ---- 1. Install Freehand on an empty data disk (unless that has been done) ----
const wanted = JSON.stringify({ freehandVersion: VERSION, packages: PACKAGES, unkernel: JSON.parse(readFileSync(root("node_modules/unkernel/package.json"), "utf8")).version });
const have = existsSync(installed) && existsSync(installedAs) ? readFileSync(installedAs, "utf8") : "";
if (have === wanted && process.env.REINSTALL !== "1") {
  console.log(`build/install.img: Freehand ${VERSION} + ${PACKAGES.join(", ")} is installed already (REINSTALL=1 installs it again)`);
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
  await sh(`apk add --no-cache ${PACKAGES.join(" ")} >/dev/null && python3 --version && bash --version | head -1`, "root");
  // Only ready-made packages (wheels): the guest has no compiler. What Freehand depends on is not pinned.
  await sh(`python3 -m venv ${HOME} && ${HOME}/bin/pip install --quiet --no-cache-dir --disable-pip-version-check --only-binary :all: freehand-ai==${VERSION}`, "user");
  await sh(`${HOME}/bin/freehand --version | grep -F '${VERSION}'`, "user");
  // pip was only needed for the install (14 MB), and there is no network in the page to use it with.
  await sh(`${HOME}/bin/pip uninstall --quiet --yes pip; rm -f ${HOME}/bin/pip*`, "user");
  await sh(`rm -rf /var/cache/apk/* /home/user/.cache; du -sh ${HOME}`, "root");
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

// ---- 2. Put the launcher in place, start Freehand as the page does, and save the machine ----
// (The launcher is written here and not during the install, so that a change to it needs no new install.)
rmSync(snapshotOut, { force: true });
// The disk, held in memory; what the machine writes stays there and is packed below. The snapshot names it the
// way the page names its own disk (the image packed below), so the two are taken for the same disk.
const state = { name: "freehand disk", identity: diskIdentity(buildId), gen: 1 };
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
// Freehand is started through a launcher of ours (scripts/freehand-launch.py), by its own name.
const placed = await machine.exec(`mkdir -p ~/.local/bin && { echo '#!${HOME}/bin/python'; cat <<'LAUNCHER'\n${launcher}\nLAUNCHER\n} > ~/.local/bin/freehand && chmod +x ~/.local/bin/freehand && freehand --version && sync`);
if (!placed.includes(VERSION)) throw new Error(`the launcher does not start Freehand ${VERSION}: ${placed}`);
if (process.env.SNAPSHOT !== "0") {
  let stateMB = 0;
  const started = performance.now();
  const snapshot = await machine.snapshot({
    buildId, progress: process.env.VERBOSE ? (text) => console.log(`  ${text}`) : undefined,
    deflate: async (bytes) => { stateMB += bytes.length / 1e6; return new Uint8Array(gzipSync(bytes, { level: 9 })); },
  });
  writeFileSync(snapshotOut, snapshot);
  console.log(`build/snapshot.bin: Freehand idle at its input screen, ${stateMB.toFixed(1)} MB packed into ${(snapshot.length / 1e6).toFixed(1)} MB (${((performance.now() - started) / 1000).toFixed(0)} s)`);
}

// ---- 3. Pack the blocks that have content ----
const content = [...blocks].filter(([, data]) => zero.compare(data) !== 0).sort((a, b) => a[0] - b[0]);
const image = await buildImage({
  size, blockSize: BLOCK, blocks: content, meta: { agentVersion: VERSION, packages: PACKAGES, buildId },
  deflate: async (bytes) => new Uint8Array(gzipSync(bytes, { level: 9 })),
});
writeFileSync(out, image);
console.log(`build/disk.bin: Freehand ${VERSION} + ${PACKAGES.join(", ")}, ${(content.length * BLOCK / 1e6).toFixed(1)} MB of content packed into ${(image.length / 1e6).toFixed(1)} MB`);
process.exit(0);
