// Shared pieces for the Node benchmarks: boot the same machine the page uses (src/vm.mjs) and drive Freehand on a pty.
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { fetchDistro } from "unkernel";
import { createMachine } from "../src/vm.mjs";

export const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Screen text without styling. Spaces are sometimes drawn as cursor moves, so patterns should allow them to be missing.
export const plain = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]/g, "");

// COLD=1 leaves the snapshot out, to measure a boot and a cold start of Freehand.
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
  // LAUNCHER=1: start Freehand with scripts/freehand-launch.py as it is now, not as the disk has it (after a boot
  // only: a saved machine holds a Freehand that is already running), to try a change without `npm run disk`.
  if (process.env.LAUNCHER && machine.info.start === "booted") await machine.exec(`{ head -1 ~/.local/bin/freehand; cat <<'LAUNCHER'\n${readFileSync(root("scripts/freehand-launch.py"), "utf8")}\nLAUNCHER\n} > /tmp/launcher && cat /tmp/launcher > ~/.local/bin/freehand`);
  return { machine, calls, done, bootMs: performance.now() - t0 };
}

// What Freehand's input screen shows while it waits for a prompt.
export const READY = /Ask\s*anything/;

// Start Freehand on a pty and return helpers to wait for screen text and to type. (Freehand draws only what changed
// on its screen, so text that was there before in the same place is not written again: wait for text that is new.)
export async function startAgent(machine, { cols = 120, rows = 40 } = {}) {
  let text = "";
  let bytes = 0;
  let ended = false;
  let drawn = performance.now(); // when something to see was last written (not only control sequences)
  const marks = []; // [length of text, time] after each piece of output: when a place in text was written
  const decoder = new TextDecoder();
  const t0 = performance.now();
  const proc = await machine.spawn("agent", { cols, rows }, (b) => { bytes += b.length; const t = plain(decoder.decode(b, { stream: true })); text += t; marks.push([text.length, performance.now()]); if (/\S/.test(t)) drawn = performance.now(); }, () => { ended = true; });
  const until = async (re, ms, from = 0) => {
    const t = performance.now();
    while (performance.now() - t < ms) { if (re.test(text.slice(from))) return performance.now() - t; if (ended) return NaN; await sleep(10); }
    return NaN;
  };
  // Wait until nothing new has been drawn for `ms`; returns when the last of it was drawn.
  const settled = async (ms = 600, limit = 120000) => { const t = performance.now(); while (performance.now() - drawn < ms && performance.now() - t < limit && !ended) await sleep(20); return drawn; };
  // After a boot Freehand's launcher is still loading the Anthropic library for a while (scripts/freehand-launch.py).
  const warmedUp = async () => { for (let i = 0; i < 240 && !(await machine.exec("test -e /tmp/unkernel-cc-warm && echo yes")); i++) await sleep(250); };
  // When the first match of `re` after `from` was written (NaN if it is not there).
  const writtenAt = (re, from = 0) => { const m = re.exec(text.slice(from)); if (!m) return NaN; const end = from + m.index + m[0].length; return marks.find(([length]) => length >= end)?.[1] ?? NaN; };
  return {
    proc, until, settled, warmedUp, writtenAt, t0,
    get text() { return text; }, get bytes() { return bytes; }, get ended() { return ended; },
    type: (s) => proc.write(s),
  };
}

export const median = (xs) => { const a = xs.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : NaN; };
