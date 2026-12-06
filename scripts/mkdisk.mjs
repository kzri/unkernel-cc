// Builds a data disk with Claude Code on it and writes its non-empty blocks to build/disk.kwsparse.gz.
// Alpine is booted on unkernel in Node, and the image's own installer fetches Claude Code from the official download site.
//  npm run disk                              installs the default version (the one this was tested with)
//  CLAUDE_VERSION=2.1.340 npm run disk       installs another version
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, encodeKwsparse, fetchDistro, openDisk } from "unkernel/node";
const VERSION = process.env.CLAUDE_VERSION || "2.1.337"; // the tested version. Skipping the first-run screens and the trust prompt may stop working with other versions
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(root("build"), { recursive: true });
const raw = root("build/disk.img"); // the working disk image (a 4 GiB sparse file, removed at the end)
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
// Remove zstd (only needed for the install) and the apk cache
await sh("apk del zstd >/dev/null 2>&1; rm -rf /var/cache/apk/*; du -sh /home/user/.local", "root");
await vm.sync(); vm.write("poweroff\n"); await vm.exited;
const size = statSync(raw).size, BS = 4096, CH = 4 << 20, fd = openSync(raw, "r"), buf = Buffer.alloc(CH), zero = Buffer.alloc(BS), blocks = [];
for (let off = 0; off < size; off += CH) {
  const n = readSync(fd, buf, 0, CH, off);
  for (let p = 0; p < n; p += BS) if (buf.compare(zero, 0, BS, p, p + BS) !== 0) blocks.push([(off + p) / BS, Uint8Array.prototype.slice.call(buf, p, p + BS)]);
}
closeSync(fd);
const sparse = encodeKwsparse({ size, blockSize: BS, blocks });
const gz = gzipSync(sparse, { level: 9 });
writeFileSync(root("build/disk.kwsparse.gz"), gz);
rmSync(raw);
console.log(`build/disk.kwsparse.gz: ${blocks.length} blocks, ${(sparse.length / 1e6).toFixed(1)} MB raw, ${(gz.length / 1e6).toFixed(1)} MB gzip`);
process.exit(0);
