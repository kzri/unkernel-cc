// The Linux that runs Claude Code: boots from the embedded kernel, Alpine image and Claude Code disk,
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
// is a saved machine with Claude Code already started: when it belongs to this disk the machine is resumed from it
// instead of booting, and the first spawn("claude") takes over the Claude Code that is already running. If it cannot
// be used, the machine boots as it does without one. In place of the snapshot's bytes, parts.snapshot may be what
// prepareSnapshot() made of them, or the promise of that.
// (scripts/mkdisk.mjs passes a writable disk device as parts.disk instead, and calls snapshot() to make that file.)
// The work folder (~/work) lives in this thread's memory (MemoryFs) and is mounted into the guest.
//   files:    what to put there at start: a list of [path, { type: "dir" | "file" | "symlink", mode, data, target }], parents first
//   onFiles:  called on every change with (puts, dels) = (what was written, paths that are gone). Saving is the caller's job.
//   onBridge: called for every API call the bridge forwards (when the response starts, and again with done: true)
// options.test holds switches for tests and measurements:
//   { mock: use the mock API, settings: Claude Code settings (~/.claude/settings.json), env: extra environment variables,
//     askTrust: show the folder trust prompt every time, memoryMiB, disk: LazyDisk options, kernel: more createKernel options,
//     fetchImpl: a function to use instead of fetch() for API calls, cold: boot even if there is a snapshot,
//     clockAhead: seconds to set the guest's clock ahead right after a restore, as if the build were that old }
// Anything that changes how the guest or Claude Code is set up (settings, env, askTrust, memoryMiB, kernel, workOnDisk)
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
  // The disk with Claude Code on it. It is inflated piece by piece as the guest reads it; writes go to an overlay in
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
  let warm = null; // after a restore: the Claude Code that is already running, until spawn() takes it over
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
    // Give a program the same addresses every time it starts: no address-space randomisation (ASLR) in the guest.
    // unkernel finds the code it has already translated by address, so with ASLR every bash and git that Claude Code
    // runs is translated from nothing again. It is a kernel setting, so the snapshot carries it. What is given up is
    // one protection for programs inside the guest; the guest as a whole stays inside the browser's sandbox.
    // (unkernel itself boots this way in versions after the one used here.)
    await vm.exec("sh", ["-c", "echo 0 > /proc/sys/kernel/randomize_va_space"], { user: "root" }).catch((err) => console.warn(`unkernel-cc: could not turn off ASLR in the guest (${err?.message ?? err})`));
  }
  // A restored Claude Code was "first started" when the snapshot was taken, and it acts on that date: a build older
  // than an hour got a dialog after the first reply of every session (a notice meant for people who have used
  // Claude Code for a while), which held back the next prompt. A machine that boots starts with a new config on
  // every load, so give the restored one the same: started now. Claude Code watches the file and reads it again.
  // (Done alongside the other steps below; a failure is not worth stopping for.)
  const startedNow = !restored ? null : (async () => {
    if (test.clockAhead) await vm.exec("sh", ["-c", `date -s @$(( $(date +%s) + ${Math.round(test.clockAhead)} ))`], { user: "root" });
    await vm.exec("sh", ["-c", STARTED_NOW]);
  })().catch((err) => console.warn(`unkernel-cc: could not set Claude Code's start date (${err?.message ?? err})`));
  const listener = await vm.spawn(...BRIDGE_LISTEN, { pty: false }); // (a restore ends the one that ran when the snapshot was taken)
  listener.stdout.cancel(); listener.stderr.cancel();
  if (test.workOnDisk) await vm.exec("mkdir", ["-p", WORK]);
  // Skip the first-run screens (theme, notices, connectivity check, login). The connectivity check tries to reach
  // api.anthropic.com directly, which always fails in a guest without a network, and Claude Code then exits.
  // The same file marks the work folder as trusted. Claude Code asks "do you trust this folder?" on every start and
  // keeps the answer here (projects[folder].hasTrustDialogAccepted); in this setup the file is reset on every reload,
  // so it would ask every time. The work folder only holds what the user made and saved in this browser, so it is
  // trusted up front. Open with ?trust=ask to get the prompt back.
  const config = { hasCompletedOnboarding: true };
  if (!test.askTrust) config.projects = { [WORK]: { hasTrustDialogAccepted: true } };
  if (!restored) await vm.exec("sh", ["-c", `cat > ${CONFIG}`], { input: JSON.stringify(config) }); // a restored Claude Code has read it already
  if (test.settings) await vm.exec("sh", ["-c", "mkdir -p /home/user/.claude && cat > /home/user/.claude/settings.json"], { input: JSON.stringify(test.settings) });
  const kernelVersion = (await vm.exec("uname", ["-r"])).stdout.trim();
  await startedNow;

  const claudeEnv = {
    ANTHROPIC_BASE_URL: BRIDGE_URL,          // point the API at the bridge
    ANTHROPIC_AUTH_TOKEN: "set-in-the-page", // a placeholder; the bridge puts in the real key
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    // Claude Code runs commands in bash or zsh only; Alpine's own shell is BusyBox sh. scripts/mkdisk.mjs installs bash.
    SHELL: "/bin/bash",
    // Claude Code's JavaScript engine (JavaScriptCore, in Bun) on the guest's one emulated CPU. Measured 2026-12-07
    // over 30 commands run in a row with the Bash tool (bench/tools.mjs), each timed from the request that is
    // answered with the command to the request that carries its result:
    // - No concurrent garbage collection. With one CPU the collector's thread only takes turns with the program,
    //   and a collection dragged on for seconds: 7 of the 30 commands took over 2.5 s, one of them 8 s on a resumed
    //   machine. Collecting in one go, none did.
    // - Of the JIT, only the first tier (baseline). With it a command takes 1.0 s on average, without any JIT 1.6 s.
    //   The optimising tiers cost more to compile, and for the emulator to translate, than they give back: with
    //   them the first prompt is sent after 2.2 s instead of 1.5 s, and the 30 commands are no faster.
    // Both together, on a resumed machine: 0.98 s a command (the longest 1.4 s), before 2.0 s (the longest 8.3 s).
    // The price: the first prompt of a session is sent after 1.7 s instead of 1.5 s, a cold start takes 0.3 s
    // longer, and Claude Code uses 50 to 100 MB more memory in a long session.
    BUN_JSC_useDFGJIT: "0",
    BUN_JSC_useConcurrentGC: "0",
    // Turn off the timer with which Claude Code's runtime (Bun) asks for garbage collections: every second while the
    // heap changes, which at an idle prompt ends in a full collection about every 12 s, each 0.5 to 1.5 s of emulated
    // CPU. Collections still happen when enough has been allocated, and memory during a session is the same.
    // Measured 2026-12-07 without the timer: input screen after 5.4 s instead of 6.6 s (cold start), a key echoed in
    // 66 ms instead of 88, the first prompt sent after 1.5 s instead of 2.2 s, idle CPU a fifth of what it was.
    BUN_GC_TIMER_DISABLE: "1",
    ...test.env,
  };

  return {
    // start: "restored" when the machine was resumed from the snapshot, "booted" otherwise (note says why, if a snapshot was there)
    info: { claudeVersion: diskImage?.claudeVersion ?? "", kernelVersion, start: restored ? "restored" : "booted", note },
    setKey(value) { key = value; },

    // Start a program on a terminal: a login shell when kind is "shell", otherwise Claude Code. Both start in the work folder.
    // Output goes to onOutput(bytes); onEnded() is called when it exits. The result says whether a running Claude Code
    // was taken over (resumed) instead of a new one started.
    async spawn(kind, { cols, rows }, onOutput, onEnded) {
      let proc = null, resumed = false;
      if (kind !== "shell" && warm) {
        // Take over the Claude Code that was running when the snapshot was taken. Its terminal is new, so first play
        // what it had written; if the size differs it is told and draws its screen again.
        const { session, prelude } = warm;
        warm = null;
        try {
          proc = await vm.attach(session, { cols, rows, replay: false });
          onOutput(prelude);
          resumed = true;
        } catch (err) {
          console.warn(`unkernel-cc: the running Claude Code could not be taken over (${err?.message ?? err}); starting it`);
        }
      }
      proc ??= kind === "shell"
        ? await vm.spawn(undefined, undefined, { cwd: WORK, cols, rows })
        : await vm.spawn("claude", [], { cwd: WORK, cols, rows, env: claudeEnv });
      proc.output.pipeTo(new WritableStream({ write: onOutput })).catch(() => {});
      proc.ended.then(onEnded, onEnded);
      return {
        resumed, // true: this is the Claude Code from the snapshot, already at its input screen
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

    // For scripts/mkdisk.mjs: start Claude Code, wait until it sits idle at its input screen, then save the machine
    // and stop it. Returns the snapshot container (snapshot.mjs). The machine cannot be used afterwards.
    // settleMs: how long to let Claude Code run at its input screen first. It keeps working for a while after the
    // screen is drawn (deferred startup work; and it only counts a start as healthy after 10 s, until when a restart
    // falls back to its classic renderer). Whatever is finished here is not repeated in every session.
    // progress(text) is called once a second while waiting.
    async snapshot({ buildId, deflate, cols = 120, rows = 40, timeoutMs = 180_000, settleMs = 15_000, progress = () => {} }) {
      listener.kill?.(); // it would not survive the restore; a new one is started then
      const chunks = [];
      let bytes = 0, last = performance.now(), ended = false;
      const proc = await vm.spawn("claude", [], { cwd: WORK, cols, rows, env: claudeEnv, detachable: true, detachTimeout: 24 * 3600 * 1000 });
      const decoder = new TextDecoder("latin1");
      proc.output.pipeTo(new WritableStream({ write(chunk) {
        chunks.push(chunk.slice()); bytes += chunk.length; last = performance.now();
        // There is no terminal here to answer Claude Code's question, so answer as xterm.js would.
        if (decoder.decode(chunk).includes(DEVICE_ATTRIBUTES_QUERY)) proc.write(DEVICE_ATTRIBUTES_ANSWER).catch(() => {});
      } })).catch(() => {});
      proc.ended.then(() => { ended = true; }, () => { ended = true; });
      // The input screen is there once a screenful has been written and nothing has followed for a while.
      const start = performance.now();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (done, what) => {
        while (!(await done())) {
          if (ended) throw new Error(`Claude Code exited before ${what}`);
          if (performance.now() - start > timeoutMs) throw new Error(`Claude Code did not reach ${what} in time`);
          await sleep(100);
        }
      };
      const quiet = () => bytes >= 1000 && performance.now() - last > 3000;
      await waitFor(quiet, "its input screen");
      // Then let it settle: the time above, and until it has used next to no CPU for five seconds in a row.
      const shown = performance.now();
      const pid = (await vm.exec("pgrep", ["-x", "claude"])).stdout.trim().split("\n")[0];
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
        return now - shown >= settleMs && !!before && samples.at(-1)[1] - before[1] < 0.25 && quiet();
      }, "an idle state");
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
// Claude Code's own config file, and a command that sets the date it was first started to now (see the restore above).
const CONFIG = "/home/user/.claude.json";
const STARTED_NOW = `sed -i 's/"firstStartTime": *"[^"]*"/"firstStartTime": "'"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"'"/' ${CONFIG}`;
// How the Claude Code disk of one build is named in a snapshot (LazyDisk.snapshotState, and the build's disk device).
export const diskIdentity = (buildId) => `unkernel-cc:disk:${buildId}`;
