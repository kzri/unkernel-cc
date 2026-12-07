// Shared pieces for the Node benchmarks: boot the same machine the page uses (src/vm.mjs) and drive Claude Code on a pty.
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { fetchDistro } from "unkernel";
import { createMachine } from "../src/vm.mjs";

export const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Screen text without styling. Spaces are sometimes drawn as cursor moves, so patterns should allow them to be missing.
export const plain = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]/g, "");

// COLD=1 leaves the snapshot out, to measure a boot and a cold start of Claude Code.
let cached = null;
export async function loadParts() {
  const snapshot = root("build/snapshot.bin");
  cached ??= {
    kernel: new Uint8Array(readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"))),
    distro: new Uint8Array(readFileSync(await fetchDistro("alpine"))),
    disk: new Uint8Array(readFileSync(root(process.env.DISK ?? "build/disk.bin"))), // stays packed; the machine inflates what it reads
    ...(existsSync(snapshot) && !process.env.COLD && !process.env.DISK ? { snapshot: new Uint8Array(readFileSync(snapshot)) } : {}),
  };
  return cached;
}

export async function boot(options = {}) {
  const calls = [], done = [];
  const t0 = performance.now();
  const machine = await createMachine({ ...(await loadParts()) }, { // a copy: the machine drops the snapshot once it has used it
    ...options,
    onBridge: (e) => { if (e.phase === "response") calls.push({ ...e, at: performance.now() }); else if (e.phase === "done") done.push({ ...e, at: performance.now() }); },
    test: { mock: true, ...options.test },
  });
  machine.setKey("bench-key");
  return { machine, calls, done, bootMs: performance.now() - t0 };
}

// Start Claude Code on a pty and return helpers to wait for screen text and to type.
export async function startClaude(machine, { cols = 120, rows = 40 } = {}) {
  let text = "";
  let bytes = 0;
  let ended = false;
  const decoder = new TextDecoder();
  const t0 = performance.now();
  const proc = await machine.spawn("claude", { cols, rows }, (b) => { bytes += b.length; text += plain(decoder.decode(b, { stream: true })); }, () => { ended = true; });
  const until = async (re, ms, from = 0) => {
    const t = performance.now();
    while (performance.now() - t < ms) { if (re.test(text.slice(from))) return performance.now() - t; if (ended) return NaN; await sleep(10); }
    return NaN;
  };
  return {
    proc, until, t0,
    get text() { return text; }, get bytes() { return bytes; }, get ended() { return ended; },
    type: (s) => proc.write(s),
  };
}

export const median = (xs) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : NaN; };
