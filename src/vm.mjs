// The Linux that runs Freehand: boots from the embedded kernel, Alpine image and Freehand disk,
// and sets up the bridge to the API (bridge.mjs). Works the same on the page thread, inside a Web Worker and under Node.
import { createKernel, decodeSnapshot, encodeSnapshot, MemoryFs } from "unkernel"; // the web build in the browser, the Node build under Node
import { apiBase, isGateway } from "./api.mjs";
import { apiBridge, BRIDGE_LISTEN, BRIDGE_URL, mockApi } from "./bridge.mjs";
import { gunzip, LazyDisk, parseImage } from "./lazy-disk.mjs";
import { DEVICE_ATTRIBUTES_ANSWER, DEVICE_ATTRIBUTES_QUERY, packSnapshot, terminalPrelude, unpackSnapshot } from "./snapshot.mjs";

// Where API calls go: api.anthropic.com, or the gateway given when the page was built (API_URL=..., see src/api.mjs).
// scripts/build.mjs puts the address in place of BUILD_API_URL; under Node there is no such name.
export const API = apiBase(typeof BUILD_API_URL === "string" ? BUILD_API_URL : "");
export const WORK = "/home/user/work";

// parts: { kernel, distro, disk, snapshot? }, each a Uint8Array. kernel and distro may be gzipped (the page embeds
// them so). disk is an image in the format of lazy-disk.mjs and stays packed. snapshot (optional, see snapshot.mjs)
// is a saved machine with Freehand already started: when it belongs to this disk the machine is resumed from it
// instead of booting, and the first spawn("agent") takes over the Freehand that is already running. If it cannot
// be used, the machine boots as it does without one. In place of the snapshot's bytes, parts.snapshot may be what
// prepareSnapshot() made of them, or the promise of that.
// (scripts/mkdisk.mjs passes a writable disk device as parts.disk instead, and calls snapshot() to make that file.)
// The work folder (~/work) lives in this thread's memory (MemoryFs) and is mounted into the guest.
//   files:    what to put there at start: a list of [path, { type: "dir" | "file" | "symlink", mode, data, target }], parents first
//   onFiles:  called on every change with (puts, dels) = (what was written, paths that are gone). Saving is the caller's job.
//   onBridge: called for every API call the bridge forwards (when the response starts, and again with done: true)
// options.test holds switches for tests and measurements:
//   { mock: use the mock API, settings: more Freehand settings (~/.freehand/config.json), env: extra environment variables,
//     askTrust: let Freehand ask whether the work folder is trusted, memoryMiB, disk: LazyDisk options,
//     kernel: more createKernel options, fetchImpl: a function to use instead of fetch() for API calls,
//     cold: boot even if there is a snapshot }
// Anything that changes how the guest or Freehand is set up (settings, env, askTrust, memoryMiB, kernel, workOnDisk)
// also means a boot: the snapshot was taken with the defaults.
export async function createMachine(parts, { onBridge = () => {}, onFiles = () => {}, log = () => {}, files = [], test = {} } = {}) {
  let key = ""; // the API key. The bridge puts it on requests; the guest never gets it.

  // ---- The work folder ----
  const work = new MemoryFs();
  for (const [path, f] of files) {
    if (f.type === "dir") work.mkdirp(path, { mode: f.mode });
    else if (f.type === "symlink") work.writeLink(path, f.target);
    else work.writeFile(path, f.data, { mode: f.mode });
  }
  // Collect the paths that changed and report them together after a short wait (one write causes many notifications).
  const dirty = new Set();
  let timer = 0;
  const flush = () => {
    timer = 0;
    const puts = [], dels = [];
    for (const path of dirty) {
      const st = work.stat(path);
      if (!st) dels.push(path); // gone, or moved (including whatever was under it)
      else if (st.type === "dir") puts.push([path, { type: "dir", mode: st.mode }]);
      else if (st.type === "symlink") puts.push([path, { type: "symlink", target: work.readlink(path) }]);
      else puts.push([path, { type: "file", mode: st.mode, data: work.readFile(path) }]);
    }
    dirty.clear();
    if (puts.length || dels.length) onFiles(puts, dels);
  };
  const mark = (path) => { if (path !== "/") { dirty.add(path); timer ||= setTimeout(flush, 300); } };
  const markTree = (path) => {
    mark(path);
    if (work.stat(path)?.type === "dir") for (const name of work.list(path)) markTree((path === "/" ? "" : path) + "/" + name);
  };
  work.onChange((c) => { mark(c.path); if (c.type === "rename") markTree(c.to); });

  // ---- The machine ----
  const [kernel, image] = await Promise.all([inflated(parts.kernel), inflated(parts.distro)]);
  const distroState = { name: "alpine", identity: `unkernel-cc:alpine:${image.length}`, gen: 1 }; // read-only: it never changes
  const distro = {
    size: image.length, readOnly: true,
    read(off, views) { for (const v of views) { v.set(image.subarray(off, off + v.length)); off += v.length; } },
    write() { throw new Error("read-only"); },
    snapshotState: () => distroState,
    snapshotSeal: () => ({ state: distroState, done: Promise.resolve() }),
  };
  // The disk with Freehand on it. It is inflated piece by piece as the guest reads it; writes go to an overlay in
  // memory, so reloading the page gives the original disk back.
  const diskImage = parts.disk instanceof Uint8Array ? parseImage(parts.disk) : null;
  const openDisk = () => (diskImage ? new LazyDisk(diskImage, { ...test.disk, identity: diskImage.buildId ? diskIdentity(diskImage.buildId) : null }) : parts.disk);
  const options = (disk) => ({
    kernel, distro, disks: [disk],
    mounts: test.workOnDisk ? {} : { [WORK]: work }, // test.workOnDisk: keep ~/work on the guest's disk instead (for comparison; nothing is saved)
    commands: { "api-bridge": apiBridge({ upstream: API, gateway: isGateway(API), getKey: () => key, log: onBridge, ...(test.fetchImpl ? { fetchImpl: test.fetchImpl } : test.mock ? { fetchImpl: mockApi() } : {}) }) },
    log,
    ...test.kernel,
  });

  // ---- Resume the snapshot, or boot ----
  let vm = null, disk = null;
  let warm = null; // after a restore: the Freehand that is already running, until spawn() takes it over
  let note = "";   // why a snapshot was not used, if one was there
  const defaults = !(test.cold || test.settings || test.askTrust || test.memoryMiB || test.kernel || test.workOnDisk || Object.keys(test.env ?? {}).length);
  if (parts.snapshot && diskImage?.buildId && defaults) {
    try {
      const wrongDisk = (buildId) => { if (buildId !== diskImage.buildId) throw new Error("it was taken on another disk image"); };
      if (parts.snapshot instanceof Uint8Array) wrongDisk(unpackSnapshot(parts.snapshot).buildId); // before the work of unpacking it
      const { buildId, prelude, restore } = await (parts.snapshot instanceof Uint8Array ? prepareSnapshot(parts.snapshot) : parts.snapshot);
      wrongDisk(buildId);
      disk = openDisk();
      vm = await createKernel({ ...options(disk), restore });
      warm = { session: restore.ttys?.[0], prelude };
      if (!warm.session) warm = null;
      // The kernel keeps the snapshot object it was given, and with it a second copy of the guest's memory (about
      // 290 MB; measured: 330 MB less in the browser without it). The memory is in the machine now: let go of it,
      // and free it at once instead of whenever the garbage collector gets to it (detaching does that).
      const copy = restore.memory;
      restore.memory = new Uint8Array(0);
      copy.buffer.transfer?.(0);
    } catch (err) {
      note = `the snapshot was not used: ${err?.message ?? err}`;
      console.warn(`unkernel-cc: ${note}; booting instead`);
      vm = null;
    }
  }
  const restored = !!vm;
  delete parts.snapshot; // not needed again (66 MB)
  if (!vm) {
    disk = openDisk();
    vm = await createKernel({ ...options(disk), memoryMiB: test.memoryMiB ?? MEMORY_MIB });
    // A program gets the same addresses every time it starts: unkernel boots the guest without address-space
    // randomisation (ASLR), because it finds the code it has already translated by address, and with ASLR every bash
    // and git that the agent runs would be translated from nothing again. (Up to unkernel 0.3.0-261202 this page
    // turned it off itself; test/vm.test.mjs checks that it is still off.)
  }
  const listener = await vm.spawn(...BRIDGE_LISTEN, { pty: false }); // (a restore ends the one that ran when the snapshot was taken)
  listener.stdout.cancel(); listener.stderr.cancel();
  if (test.workOnDisk) await vm.exec("mkdir", ["-p", WORK]);
  // Freehand's settings. It is sent to the bridge for the Anthropic API, with a key it looks up under a name that
  // holds only a placeholder (the launcher sets it; the bridge puts in the real key). Without a network there is
  // no catalogue of models to fetch. The terminal is dark, so it need not ask. And the work folder is trusted up
  // front: Freehand asks "do you trust the files in this folder?" at the first start in a folder and keeps the
  // answer in this file, which is new on every load, so it would ask every time; the folder only holds what the
  // user made and saved in this browser. (Trust decides whether its AGENTS.md and skills are read. Open with
  // ?trust=ask to be asked.)
  const config = {
    provider: "anthropic", api_base: BRIDGE_URL, api_key_env: KEY_ENV,
    model_catalog_url: null, theme: "dark",
    ...(test.askTrust ? {} : { projects: { [WORK]: "trusted" } }),
    ...test.settings,
  };
  if (!restored) await vm.exec("sh", ["-c", `mkdir -p ${CONFIG.replace(/\/[^/]*$/, "")} && cat > ${CONFIG}`], { input: JSON.stringify(config) }); // a restored Freehand has read it already
  const kernelVersion = (await vm.exec("uname", ["-r"])).stdout.trim();
  const agentEnv = { ...test.env };

  return {
    // start: "restored" when the machine was resumed from the snapshot, "booted" otherwise (note says why, if a snapshot was there)
    info: { agentVersion: diskImage?.agentVersion ?? "", kernelVersion, start: restored ? "restored" : "booted", note },
    setKey(value) { key = value; },

    // Start a program on a terminal: a login shell when kind is "shell", otherwise Freehand. Both start in the work folder.
    // Output goes to onOutput(bytes); onEnded() is called when it exits. The result says whether a running Freehand
    // was taken over (resumed) instead of a new one started.
    async spawn(kind, { cols, rows }, onOutput, onEnded) {
      let proc = null, resumed = false;
      if (kind !== "shell" && warm) {
        // Take over the Freehand that was running when the snapshot was taken. Its terminal is new, so first play
        // what it had written; if the size differs it is told and draws its screen again.
        const { session, prelude } = warm;
        warm = null;
        try {
          proc = await vm.attach(session, { cols, rows, replay: false });
          onOutput(prelude);
          resumed = true;
        } catch (err) {
          console.warn(`unkernel-cc: the running Freehand could not be taken over (${err?.message ?? err}); starting it`);
        }
      }
      proc ??= kind === "shell"
        ? await vm.spawn(undefined, undefined, { cwd: WORK, cols, rows })
        : await vm.spawn(AGENT, [], { cwd: WORK, cols, rows, env: agentEnv });
      proc.output.pipeTo(new WritableStream({ write: onOutput })).catch(() => {});
      proc.ended.then(onEnded, onEnded);
      return {
        resumed, // true: this is the Freehand from the snapshot, already at its input screen
        write: (data) => { proc.write(data).catch(() => {}); },
        resize: (c, r) => proc.resize(c, r),
        kill: (signal) => proc.kill(signal), // e.g. "STOP" and "CONT" to pause and resume
      };
    },

    // Run one command in the work folder and return what it printed. user: "root" to run it as root.
    async exec(script, { user } = {}) { const r = await vm.exec("sh", ["-lc", script], { cwd: WORK, ...(user ? { user } : {}) }); return (r.stdout + r.stderr).trim(); },

    // Put a file into the work folder from the host (an upload). The guest sees it within a second.
    putFile(path, bytes) {
      const top = "/" + path.split("/").filter(Boolean)[0];
      work.writeFile(path, bytes);
      markTree(top); // the file, and any folders that were created for it
    },

    // The work folder as a .tar.gz, made by the guest's tar.
    async archive() {
      const r = await vm.exec("tar", ["czf", "-", "-C", WORK, "."], { encoding: "buffer", maxBuffer: 1 << 30 });
      if (r.exitCode !== 0) throw new Error(new TextDecoder().decode(r.stderr).trim() || `tar failed (${r.exitCode})`);
      return r.stdout;
    },

    stats: () => ({ disk: { ...disk.stats, chunks: disk.chunkCount } }),

    // For scripts/mkdisk.mjs: start Freehand, wait until it sits idle at its input screen, then save the machine
    // and stop it. Returns the snapshot container (snapshot.mjs). The machine cannot be used afterwards.
    // settleMs: how long to let Freehand run at its input screen first. Its launcher loads the Anthropic library
    // beside the start (12 s of the guest's CPU, see scripts/freehand-launch.py), and the snapshot waits for that:
    // whatever is finished here is not repeated in every session.
    // progress(text) is called once a second while waiting.
    async snapshot({ buildId, deflate, cols = 120, rows = 40, timeoutMs = 180_000, settleMs = 5_000, progress = () => {} }) {
      listener.kill?.(); // it would not survive the restore; a new one is started then
      const chunks = [];
      let bytes = 0, last = performance.now(), ended = false;
      const proc = await vm.spawn(AGENT, [], { cwd: WORK, cols, rows, env: agentEnv, detachable: true, detachTimeout: 24 * 3600 * 1000 });
      const decoder = new TextDecoder("latin1");
      proc.output.pipeTo(new WritableStream({ write(chunk) {
        const text = decoder.decode(chunk);
        chunks.push(chunk.slice()); bytes += chunk.length;
        // Freehand refreshes its screen eight times a second, and with nothing new that is a few control sequences
        // (cursor off and on). Only output with something to see in it counts as its last.
        if (/\S/.test(text.replace(CONTROL_SEQUENCES, ""))) last = performance.now();
        // There is no terminal here to answer a question about itself, so answer as xterm.js would.
        if (text.includes(DEVICE_ATTRIBUTES_QUERY)) proc.write(DEVICE_ATTRIBUTES_ANSWER).catch(() => {});
      } })).catch(() => {});
      proc.ended.then(() => { ended = true; }, () => { ended = true; });
      // The input screen is there once a screenful has been written and nothing new has been drawn for a while.
      const start = performance.now();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (done, what) => {
        while (!(await done())) {
          const seen = () => `${bytes} bytes written, the last ${((performance.now() - last) / 1000).toFixed(1)} s ago, ending with ${JSON.stringify(new TextDecoder().decode(chunks.at(-1) ?? new Uint8Array(0)).slice(-200))}`;
          if (ended) throw new Error(`Freehand exited before ${what} (${seen()})`);
          if (performance.now() - start > timeoutMs) throw new Error(`Freehand did not reach ${what} in time (${seen()})`);
          await sleep(100);
        }
      };
      const quiet = () => bytes >= 1000 && performance.now() - last > 3000;
      await waitFor(quiet, "its input screen");
      // Then let it settle: until the launcher has loaded the Anthropic library, for the time above, and until it
      // has used next to no CPU for five seconds in a row.
      const shown = performance.now();
      await waitFor(async () => (await vm.exec("test", ["-e", WARM_MARK])).exitCode === 0, "the end of its warm-up");
      const pid = (await vm.exec("sh", ["-c", `for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ${AGENT} ] && echo \${d#/proc/}; done`])).stdout.trim().split("\n")[0]; // (BusyBox's pgrep -x does not go by this name)
      if (!pid) throw new Error(`no process named ${AGENT} in the guest`);
      const cpuSeconds = async () => { // user + system time of the process so far
        const fields = (await vm.exec("cat", [`/proc/${pid}/stat`])).stdout.split(") ").pop().split(" ");
        return (Number(fields[11]) + Number(fields[12])) / 100;
      };
      const samples = []; // [time, cpu seconds], one a second
      await waitFor(async () => {
        const now = performance.now();
        if (!samples.length || now - samples.at(-1)[0] >= 1000) samples.push([now, await cpuSeconds()]);
        const before = samples.findLast(([t]) => now - t >= 5000);
        if (samples.at(-1)[0] === now) progress(`at its input screen for ${((now - shown) / 1000).toFixed(0)} s: ${samples.at(-1)[1].toFixed(2)} s of CPU so far${before ? ` (${(samples.at(-1)[1] - before[1]).toFixed(2)} s in the last 5 s)` : ""}, last output ${((now - last) / 1000).toFixed(1)} s ago`);
        return now - shown >= settleMs && !!before && samples.at(-1)[1] - before[1] < 0.4 && quiet();
      }, "an idle state");
      // Memory that was freed keeps what was in it, and the snapshot would hold that too (8 MB, 2 MB packed).
      // So the free memory is used once for a file of zeros that is removed again: what is free is empty then.
      await vm.exec("sh", ["-c", ZERO_FREE_MEMORY], { user: "root" });
      let saved = null;
      for (let attempt = 0; !saved; attempt++) { // refused while a request to the work folder is in flight: try again
        try { saved = await vm.snapshot({ stop: true }); } catch (err) { if (attempt >= 5) throw err; await new Promise((r) => setTimeout(r, 500)); }
      }
      return packSnapshot({ meta: { buildId, cols, rows }, prelude: terminalPrelude(chunks), state: encodeSnapshot(saved), deflate });
    },
  };
}

// The long part of resuming a snapshot, which needs neither the kernel nor the disk: unpack the container and
// inflate the saved machine (about 290 MB). The page has this done while it is still loading (early.mjs, worker.mjs).
export async function prepareSnapshot(bytes) {
  const saved = unpackSnapshot(bytes);
  const prelude = saved.prelude.slice();
  const state = await saved.readState();
  // unkernel's decoder copies the guest's memory into an array of its own and remembers which parts have content
  // (the restore then touches only those). The other fields may still point into `state`, and the kernel keeps
  // the snapshot object: decode them again from a copy, then free `state` (detaching it frees it at once).
  const { memory, ...rest } = decodeSnapshot(state);
  const restore = decodeSnapshot(encodeSnapshot({ ...rest, memory: new Uint8Array(0) }));
  restore.memory = memory;
  state.buffer.transfer?.(0);
  return { buildId: saved.buildId, prelude, restore };
}

// The kernel and the Alpine image as the page embeds them are gzipped; unpacked here, off the page's thread.
const inflated = async (part) => { const bytes = await part; return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzip(bytes) : bytes; };

// The guest's memory. A snapshot fixes it: the page resumes with what the snapshot was taken with.
const MEMORY_MIB = 2048;
// The command that starts Freehand (the launcher that scripts/mkdisk.mjs installs from scripts/freehand-launch.py),
// its settings file, the environment variable under which it looks up its key (set by the launcher, to a
// placeholder) and the file with which the launcher says that its warm-up is over.
const AGENT = "freehand";
const CONTROL_SEQUENCES = /\x1b\[[0-9;?<=>]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>78]/g; // in terminal output: CSI, OSC, character sets, keypad and cursor saves
const CONFIG = "/home/user/.freehand/config.json";
const KEY_ENV = "UNKERNEL_CC_KEY";
const WARM_MARK = "/tmp/unkernel-cc-warm";
// Fills all but 32 MB of the guest's free memory with zeros (a file in memory), and frees it again.
const ZERO_FREE_MEMORY = `sync; echo 3 > /proc/sys/vm/drop_caches
free=$(awk '/^MemFree/ { print int($2 / 1024) }' /proc/meminfo)
[ "$free" -gt 64 ] || exit 0
mkdir -p /tmp/zero && mount -t tmpfs -o size=$((free - 32))m none /tmp/zero || exit 0
dd if=/dev/zero of=/tmp/zero/fill bs=1M 2>/dev/null
umount /tmp/zero; rmdir /tmp/zero`;
// How the Freehand disk of one build is named in a snapshot (LazyDisk.snapshotState, and the build's disk device).
export const diskIdentity = (buildId) => `unkernel-cc:disk:${buildId}`;
