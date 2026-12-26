// The Linux that runs Pi: boots from the embedded kernel, Alpine image and Pi disk,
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
// is a saved machine with Pi already started: when it belongs to this disk the machine is resumed from it
// instead of booting, and the first spawn("agent") takes over the Pi that is already running. If it cannot
// be used, the machine boots as it does without one. In place of the snapshot's bytes, parts.snapshot may be what
// prepareSnapshot() made of them, or the promise of that.
// (scripts/mkdisk.mjs passes a writable disk device as parts.disk instead, and calls snapshot() to make that file.)
// The work folder (~/work) lives in this thread's memory (MemoryFs) and is mounted into the guest.
//   files:    what to put there at start: a list of [path, { type: "dir" | "file" | "symlink", mode, data, target }], parents first
//   onFiles:  called on every change with (puts, dels) = (what was written, paths that are gone). Saving is the caller's job.
//   onBridge: called for every API call the bridge forwards (when the response starts, and again with done: true)
// options.test holds switches for tests and measurements:
//   { mock: use the mock API, settings: more Pi settings (~/.pi/agent/settings.json), env: extra environment variables,
//     askTrust: let Pi ask whether the work folder is trusted, memoryMiB, disk: LazyDisk options,
//     kernel: more createKernel options, fetchImpl: a function to use instead of fetch() for API calls,
//     cold: boot even if there is a snapshot, batchMs: how long the bridge holds the pieces of a reply together,
//     extension: false to start Pi without the extension below }
// Anything that changes how the guest or Pi is set up (settings, env, askTrust, memoryMiB, kernel, workOnDisk, extension)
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
  // The disk with Pi on it. It is inflated piece by piece as the guest reads it; writes go to an overlay in
  // memory, so reloading the page gives the original disk back.
  const diskImage = parts.disk instanceof Uint8Array ? parseImage(parts.disk) : null;
  const openDisk = () => (diskImage ? new LazyDisk(diskImage, { ...test.disk, identity: diskImage.buildId ? diskIdentity(diskImage.buildId) : null }) : parts.disk);
  // API calls go to fetch(), or to what a test puts in its place; while the build rehearses a reply (snapshot()
  // below), to a made-up one. calls counts them: [begun, ended].
  const upstream = test.fetchImpl ?? (test.mock ? mockApi() : (...a) => fetch(...a));
  let rehearsal = null;
  const calls = [0, 0];
  const bridged = (e) => { if (e.phase === "request") calls[0]++; else if (e.phase !== "response") calls[1]++; onBridge(e); };
  const options = (disk) => ({
    kernel, distro, disks: [disk],
    mounts: test.workOnDisk ? {} : { [WORK]: work }, // test.workOnDisk: keep ~/work on the guest's disk instead (for comparison; nothing is saved)
    commands: { "api-bridge": apiBridge({ upstream: API, gateway: isGateway(API), getKey: () => key, log: bridged, fetchImpl: (...a) => (rehearsal ?? upstream)(...a), batchMs: () => (rehearsal ? 0 : test.batchMs ?? BATCH_MS) }) }, // (the rehearsal is to have Pi draw often)
    log,
    ...test.kernel,
  });

  // ---- Resume the snapshot, or boot ----
  let vm = null, disk = null;
  let warm = null; // after a restore: the Pi that is already running, until spawn() takes it over
  let note = "";   // why a snapshot was not used, if one was there
  const defaults = !(test.cold || test.settings || test.askTrust || test.memoryMiB || test.kernel || test.workOnDisk || test.extension === false || Object.keys(test.env ?? {}).length);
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
      // 190 MB; measured with one of 290 MB: 330 MB less in the browser without it). The memory is in the machine now: let go of it,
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
  delete parts.snapshot; // not needed again (39 MB)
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
  // Pi's settings. Its Anthropic provider is sent to the bridge, with a placeholder for a key (the bridge puts in
  // the real one). Its colours are the page's (THEME below), and of what it lists at the start only its name and the
  // keys are shown, not the extension that the page brings. And the work folder is trusted up front: Pi asks
  // before it loads extensions and settings that a folder brings along and keeps the answer in a file that is new
  // on every load, so it would ask every time; the folder only holds what the user made and saved in this browser.
  // (Open with ?trust=ask to be asked.) Without a network there is nothing to fetch from pi.dev (PI_OFFLINE: no
  // check for a newer version, no newer list of models), and with no clipboard in the guest, text that is copied
  // goes to the terminal, which hands it to the browser (PI_CLIPBOARD_OSC52).
  const settings = { defaultProvider: "anthropic", defaultProjectTrust: test.askTrust ? "ask" : "always", theme: THEME.name, quietStartup: "header", ...test.settings };
  const models = { providers: { anthropic: { baseUrl: BRIDGE_URL, apiKey: PLACEHOLDER_KEY } } };
  if (!restored) { // a restored Pi has read them already
    for (const [name, value] of [["settings.json", settings], ["models.json", models]]) await vm.exec("sh", ["-c", `mkdir -p ${CONFIG} && cat > ${CONFIG}/${name}`], { input: JSON.stringify(value) });
    await vm.exec("sh", ["-c", `mkdir -p ${CONFIG}/themes && cat > ${CONFIG}/themes/${THEME.name}.json`], { input: JSON.stringify(THEME) });
    if (test.extension !== false) await vm.exec("sh", ["-c", `mkdir -p ${CONFIG}/extensions && cat > ${CONFIG}/extensions/unkernel-cc.js`], { input: EXTENSION });
  }
  const kernelVersion = (await vm.exec("uname", ["-r"])).stdout.trim();
  const agentEnv = { PI_OFFLINE: "1", PI_CLIPBOARD_OSC52: "1", ...test.env };

  return {
    // start: "restored" when the machine was resumed from the snapshot, "booted" otherwise (note says why, if a snapshot was there)
    info: { agentVersion: diskImage?.agentVersion ?? "", kernelVersion, start: restored ? "restored" : "booted", note },
    setKey(value) { key = value; },

    // Start a program on a terminal: a login shell when kind is "shell", otherwise Pi. Both start in the work folder.
    // Output goes to onOutput(bytes); onEnded() is called when it exits. The result says whether a running Pi
    // was taken over (resumed) instead of a new one started.
    async spawn(kind, { cols, rows }, onOutput, onEnded) {
      let proc = null, resumed = false;
      if (kind !== "shell" && warm) {
        // Take over the Pi that was running when the snapshot was taken. Its terminal is new, so first play
        // what it had written; if the size differs it is told and draws its screen again.
        const { session, prelude } = warm;
        warm = null;
        try {
          proc = await vm.attach(session, { cols, rows, replay: false });
          onOutput(prelude);
          resumed = true;
        } catch (err) {
          console.warn(`unkernel-cc: the running Pi could not be taken over (${err?.message ?? err}); starting it`);
        }
      }
      proc ??= kind === "shell"
        ? await vm.spawn(undefined, undefined, { cwd: WORK, cols, rows })
        : await vm.spawn(AGENT, [], { cwd: WORK, cols, rows, env: agentEnv });
      proc.output.pipeTo(new WritableStream({ write: onOutput })).catch(() => {});
      proc.ended.then(onEnded, onEnded);
      return {
        resumed, // true: this is the Pi from the snapshot, already at its input screen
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

    // For scripts/mkdisk.mjs: start Pi, have it answer one prompt, wait until it sits idle at its input screen,
    // then save the machine and stop it. Returns the snapshot container (snapshot.mjs). The machine cannot be used
    // afterwards.
    // The prompt is a rehearsal. Pi loads the code for a request when the first one is made and Node compiles what
    // runs often, so a Pi that has done nothing yet sends its first prompt after 1.2 s, uses twice the CPU for the
    // first reply and takes 110 ms to show the first key. A made-up reply (it asks for a command, then answers in
    // Markdown), some typing and a new session leave all of that done in the saved machine, with no conversation.
    // settleMs: how long to let Pi run at its input screen at least. progress(text) is called once a second while waiting.
    async snapshot({ buildId, deflate, cols = 120, rows = 40, timeoutMs = 240_000, settleMs = 5_000, progress = () => {} }) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // First, Pi is started once only to be left again. Node keeps the code it has compiled for a program in a
      // cache and reads it at the next start, but it writes that cache when the program exits, and the Pi that is
      // saved never does. The cache is in /tmp, which is in memory and so in the saved machine (2.6 MB): Restart
      // in the page then shows Pi's input screen after 7.4 s instead of 8.9 s.
      {
        let text = "", gone = false;
        const first = await vm.spawn(AGENT, [], { cwd: WORK, cols, rows, env: agentEnv });
        const decoder = new TextDecoder("latin1");
        first.output.pipeTo(new WritableStream({ write(chunk) {
          const piece = decoder.decode(chunk);
          text = (text + piece.replace(CONTROL_SEQUENCES, "")).slice(-4000);
          if (piece.includes(DEVICE_ATTRIBUTES_QUERY)) first.write(DEVICE_ATTRIBUTES_ANSWER).catch(() => {});
        } })).catch(() => {});
        first.ended.then(() => { gone = true; }, () => { gone = true; });
        const began = performance.now();
        const until = async (done, what) => { while (!done()) { if (performance.now() - began > 90_000) throw new Error(`Pi's first start did not get to ${what} (${JSON.stringify(text.slice(-200))})`); await sleep(100); } };
        await until(() => INPUT_SCREEN.test(text) || gone, "its input screen");
        if (gone) throw new Error(`Pi exited when it was first started (${JSON.stringify(text.slice(-200))})`);
        await sleep(1500);
        for (let n = 0; n < 3 && !gone; n++) { await first.write("\x04").catch(() => {}); await sleep(400); } // Ctrl-D: leave
        await until(() => gone, "its end");
        progress(`Node's compile cache after Pi's first start: ${(await vm.exec("sh", ["-c", "du -sk /tmp/node-compile-cache 2>/dev/null | cut -f1"])).stdout.trim() || 0} KB`);
      }
      // What Pi has mapped from files (Node itself, for the most part: 49 MB) is on the disk as well and need not
      // be in the saved machine too. Most of it was for starting: in a session Pi uses 18 MB of it. So when Pi
      // makes its first API call, and has started with that, those pages are put out of memory (as far as the
      // kernel lets go of them: all but 15 MB), and only then is the call answered. What the rehearsal uses from
      // there on is read back from the disk and is in the saved machine, 30 MB in all; the saved machine is 5 MB
      // smaller packed. (Put out after the rehearsal, it was 9 MB smaller, but a resumed Pi then had to read
      // back what it uses: the first text of the first reply came 0.06 s later, and 23 MB of the disk were read.)
      let pid = "", out = null;
      const pagesOut = async () => {
        pid = (await vm.exec("sh", ["-c", `for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ${AGENT} ] && echo \${d#/proc/}; done`])).stdout.trim().split("\n")[0]; // (BusyBox's pgrep -x does not go by this name)
        if (!pid) throw new Error(`no process named ${AGENT} in the guest`);
        progress((await vm.exec("sh", ["-c", FILE_PAGES_OUT.replaceAll("PID", pid)], { user: "root" })).stdout.trim());
      };
      const reply = rehearsalApi();
      rehearsal = async (...request) => { await (out ??= pagesOut()); return reply(...request); };
      const chunks = [];
      let bytes = 0, last = performance.now(), ended = false, seen = "";
      // The prompt is given as an argument, not typed: a typed one would stay in the list that the up arrow goes through.
      const proc = await vm.spawn(AGENT, [REHEARSAL_PROMPT], { cwd: WORK, cols, rows, env: agentEnv, detachable: true, detachTimeout: 24 * 3600 * 1000 });
      const decoder = new TextDecoder("latin1");
      proc.output.pipeTo(new WritableStream({ write(chunk) {
        const text = decoder.decode(chunk);
        chunks.push(chunk.slice()); bytes += chunk.length;
        // Only output with something to see in it counts as its last (not a cursor that is moved or hidden).
        const shown = text.replace(CONTROL_SEQUENCES, "");
        if (/\S/.test(shown)) last = performance.now();
        seen = (seen + shown).slice(-4000);
        // There is no terminal here to answer a question about itself, so answer as xterm.js would.
        if (text.includes(DEVICE_ATTRIBUTES_QUERY)) proc.write(DEVICE_ATTRIBUTES_ANSWER).catch(() => {});
      } })).catch(() => {});
      proc.ended.then(() => { ended = true; }, () => { ended = true; });
      const start = performance.now();
      const waitFor = async (done, what) => {
        while (!(await done())) {
          const state = () => `${bytes} bytes written, the last ${((performance.now() - last) / 1000).toFixed(1)} s ago, ${calls[1]} of ${calls[0]} API calls ended, ending with ${JSON.stringify(seen.slice(-200))}`;
          if (ended) throw new Error(`Pi exited before ${what} (${state()})`);
          if (performance.now() - start > timeoutMs) throw new Error(`Pi did not reach ${what} in time (${state()})`);
          await sleep(100);
        }
      };
      // Something has been drawn and nothing new for a while: Pi waits for input.
      const quiet = (ms = 3000) => bytes >= 1000 && performance.now() - last > ms;
      // The rehearsal: two API calls (one answered with a command to run, one with text), then the input screen again.
      await waitFor(() => calls[1] >= 2 && calls[0] === calls[1] && quiet(1500), "the end of its first reply");
      rehearsal = null;
      for (const key of [...REHEARSAL_KEYS, ...Array.from(REHEARSAL_KEYS, () => "\x7f")]) { await proc.write(key); await sleep(60); }
      // A new session: the conversation is gone from the screen and from what the next request would carry.
      await proc.write("/new"); await sleep(500); await proc.write("\r");
      await waitFor(() => NEW_SESSION.test(seen), "a new session after the rehearsal");
      await vm.exec("rm", ["-rf", `${CONFIG}/sessions`]); // the rehearsal is not a session to come back to
      listener.kill?.(); // it would not survive the restore; a new one is started then
      progress((await vm.exec("sh", ["-c", `awk '/^[0-9a-f]+-[0-9a-f]+ / { file = ($6 ~ /^\\//) } /^Rss:/ { if (file) r += $2 } END { printf "pages mapped from files and in memory at the end: %d MB", r / 1024 }' /proc/${pid}/smaps`], { user: "root" })).stdout.trim());
      // Have it draw its whole screen, which it does when its terminal changes size: that, and not all it has
      // written since it started, is what a terminal is shown first after a restore (snapshot.mjs).
      const redrawn = async () => { const from = bytes; await waitFor(() => bytes > from && performance.now() - last > 800, "its screen drawn again"); };
      await proc.resize(cols, rows - 1); await redrawn();
      const whole = chunks.length;
      await proc.resize(cols, rows); await redrawn();
      // Then let it settle: for the time above, and until it has used next to no CPU for five seconds in a row.
      const shown = performance.now();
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
      return packSnapshot({ meta: { buildId, cols, rows }, prelude: terminalPrelude(chunks.slice(0, whole), chunks.slice(whole)), state: encodeSnapshot(saved), deflate });
    },
  };
}

// The long part of resuming a snapshot, which needs neither the kernel nor the disk: unpack the container and
// inflate the saved machine (about 190 MB). The page has this done while it is still loading (early.mjs, worker.mjs).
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
// The pieces of a streamed reply reach Pi together when they arrive within this many milliseconds of the last
// that was passed on (bridge.mjs). Pi draws its screen for every piece that reaches it on its own, and the API
// sends dozens a second: with the mock's forty, the first reply of a resumed session takes 2.1 s of the guest's
// CPU instead of 3.2 s, and the text still moves ten times a second. (Held for 50 ms a reply took a fifth more
// CPU than for 100 ms, for 150 ms a tenth less.)
const BATCH_MS = 100;
// The command that starts Pi (scripts/mkdisk.mjs installs it; its process goes by the same name), the folder with
// its settings, and what stands in its settings for the API key.
const AGENT = "pi";
const CONTROL_SEQUENCES = /\x1b\[[0-9;?<=>]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>78]/g; // in terminal output: CSI, OSC, character sets, keypad and cursor saves
const CONFIG = "/home/user/.pi/agent";
const PLACEHOLDER_KEY = "placeholder";
// Pi's colours, as numbers in the terminal's palette and not as colours of their own. What a number looks like is up to
// the page (terminal.mjs), so a Pi that was saved with the machine follows the page from light to dark and back.
// 0 to 15 are the terminal's own colours; the backgrounds are six numbers of the 256 that the page gives a tint to.
const TINT = { blue: 17, green: 22, red: 52, pink: 53, yellow: 58, plain: 236 };
const THEME = {
  name: "unkernel-cc", appearance: "dark",
  colors: {
    accent: 4, border: 4, borderAccent: 5, borderMuted: 8, success: 2, error: 1, warning: 3, muted: 8, dim: 8, text: "", thinkingText: 8,
    selectedBg: TINT.blue, scrollbarTrack: TINT.plain, scrollbarThumb: 8, searchMatchBg: TINT.yellow, searchMatchText: "",
    userMessageBg: TINT.blue, userMessageText: "", customMessageBg: TINT.pink, customMessageText: "", customMessageLabel: 5,
    toolPendingBg: TINT.plain, toolSuccessBg: TINT.green, toolErrorBg: TINT.red, toolTitle: "", toolOutput: 7,
    mdHeading: 4, mdLink: 4, mdLinkUrl: 8, mdCode: 5, mdCodeBlock: "", mdCodeBlockBorder: 8, mdQuote: 7, mdQuoteBorder: 8, mdHr: 8, mdListBullet: 1,
    toolDiffAdded: 2, toolDiffRemoved: 1, toolDiffContext: 8,
    syntaxComment: 8, syntaxKeyword: 4, syntaxFunction: 5, syntaxVariable: "", syntaxString: 2, syntaxNumber: 1, syntaxType: 6, syntaxOperator: 7, syntaxPunctuation: 7,
    thinkingOff: 8, thinkingMinimal: 8, thinkingLow: 6, thinkingMedium: 4, thinkingHigh: 5, thinkingXhigh: 1, thinkingMax: 1, bashMode: 2,
  },
};
// An extension for Pi, which it loads from its settings folder when it starts. It slows the indicator that Pi shows
// beside "Working" while it waits for the model: Pi's own has ten frames, 80 ms apart, and Pi lays out its whole
// screen for each, which in this guest is a fifth of a core for as long as the model thinks. Four frames, 250 ms
// apart, in the colours of Pi's theme.
const EXTENSION = `// Written by the page (unkernel-cc, src/vm.mjs).
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    const { theme } = ctx.ui;
    ctx.ui.setWorkingIndicator({ frames: [theme.fg("dim", "\u00b7"), theme.fg("muted", "\u2022"), theme.fg("accent", "\u25cf"), theme.fg("muted", "\u2022")], intervalMs: 250 });
  });
}
`;
// The rehearsal before the machine is saved (snapshot() above): the prompt (the mock API answers "mock-tool: x"
// with a request to run x), the keys typed and deleted again afterwards, and what Pi says once /new has taken effect.
const REHEARSAL_PROMPT = "mock-tool: echo ready";
const REHEARSAL_KEYS = "The quick brown fox jumps over the lazy dog 0123456789 日本語の入力を試します。";
const NEW_SESSION = /New\s*session\s*started/;
const INPUT_SCREEN = /\/\s*commands/; // in the key hints under Pi's name, which it draws with its input field
const REHEARSAL_REPLY = `## Rehearsal

This reply is never shown: it only has Pi draw what a reply is **usually** made of, with \`code\`, *emphasis* and a [link](https://example.com/).

1. A list with numbers
2. and a second item

- A list without
- and \`another\` item

\`\`\`js
export function answer(a, b = 7) {
  return a * b; // 42
}
\`\`\`

\`\`\`python
def answer(a: int, b: int = 7) -> int:
    return a * b
\`\`\`

\`\`\`bash
for f in *.txt; do echo "$f"; done
\`\`\`

| Column | Value |
| --- | --- |
| one | 1 |
| two | 2 |

> A quotation, and a last paragraph of plain text that is long enough to be wrapped at the edge of the screen, as most paragraphs of a reply are.
`;
// The reply is sent six times over, in some 1100 pieces, 20 ms apart (Pi draws its screen for a piece that comes
// 16 ms or more after the last): Node compiles a function anew, to run faster, once it has run often enough, and
// what draws a reply gets there over the first three or four replies of a session. Measured on the resumed
// machine: after one copy of the reply, the first reply of a session took 4.4 s of the guest's CPU and a key
// appeared after 31 ms; after six, 3.1 s and 19 ms; after sixteen, the same.
const rehearsalApi = () => {
  const pieces = REHEARSAL_REPLY.repeat(6).match(/[\s\S]{1,6}/g);
  return mockApi({ deltas: pieces.length, intervalMs: 20, words: (i) => pieces[i] });
};
// Fills all but 32 MB of the guest's free memory with zeros (a file in memory), and frees it again.
const ZERO_FREE_MEMORY = `sync; echo 3 > /proc/sys/vm/drop_caches
free=$(awk '/^MemFree/ { print int($2 / 1024) }' /proc/meminfo)
[ "$free" -gt 64 ] || exit 0
mkdir -p /tmp/zero && mount -t tmpfs -o size=$((free - 32))m none /tmp/zero || exit 0
dd if=/dev/zero of=/tmp/zero/fill bs=1M 2>/dev/null
umount /tmp/zero; rmdir /tmp/zero`;
// Puts the pages that process PID has mapped from files out of memory. The kernel has no call for that from outside
// the process, but it does it by itself when memory runs short: so memory is made short with a file of zeros in
// memory, which is removed again. First by all that is free but 16 MB, then 2 MB at a time until those pages are
// out, or until the kernel counts less than 12 MB as available (it ends the largest process, which is Pi, when it
// finds no memory at all: a build that asked for 41 MB more than was free lost Pi that way). Prints what it did.
const FILE_PAGES_OUT = `mapped() { awk '/^[0-9a-f]+-[0-9a-f]+ / { file = ($6 ~ /^\\//) } /^Rss:/ { if (file) r += $2 } END { print int(r / 1024) }' /proc/PID/smaps; }
kb() { awk -v name="$1:" '$1 == name { print int($2 / 1024) }' /proc/meminfo; }
before=$(mapped)
sync; echo 3 > /proc/sys/vm/drop_caches
free=$(kb MemFree)
[ "\${before:-0}" -gt 8 ] && [ "$free" -gt 64 ] || { echo "pages mapped from files: $before MB (left in memory)"; exit 0; }
mkdir -p /tmp/zero && mount -t tmpfs -o size=$((free + before + 64))m none /tmp/zero || exit 0
dd if=/dev/zero of=/tmp/zero/fill bs=1M count=$((free - 16)) 2>/dev/null
steps=0
while [ "$(mapped)" -gt 3 ] && [ "$(kb MemAvailable)" -gt 12 ] && [ $steps -lt 80 ]; do head -c 2097152 /dev/zero >> /tmp/zero/fill; steps=$((steps + 1)); done
echo "pages mapped from files: $before MB, of which $(mapped) MB are still in memory ($((steps * 2 - 16)) MB more than was free were asked for, $(kb MemAvailable) MB counted as available then)"
umount /tmp/zero; rmdir /tmp/zero`;
// How the Pi disk of one build is named in a snapshot (LazyDisk.snapshotState, and the build's disk device).
export const diskIdentity = (buildId) => `unkernel-cc:disk:${buildId}`;
