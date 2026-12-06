// The Linux that runs Claude Code: boots from the embedded kernel, Alpine image and Claude Code disk,
// and sets up the bridge to the API (bridge.mjs). Works the same on the page thread, inside a Web Worker and under Node.
import { createKernel, MemoryFs } from "unkernel"; // the web build in the browser, the Node build under Node
import { apiBridge, BRIDGE_LISTEN, BRIDGE_URL, mockApi } from "./bridge.mjs";
import { LazyDisk, parseImage } from "./lazy-disk.mjs";

export const API = "https://api.anthropic.com";
export const WORK = "/home/user/work";

// parts: { kernel, distro, disk }, each a Uint8Array. disk is an image in the format of lazy-disk.mjs and stays packed.
// The work folder (~/work) lives in this thread's memory (MemoryFs) and is mounted into the guest.
//   files:    what to put there at start: a list of [path, { type: "dir" | "file" | "symlink", mode, data, target }], parents first
//   onFiles:  called on every change with (puts, dels) = (what was written, paths that are gone). Saving is the caller's job.
//   onBridge: called for every API call the bridge forwards (when the response starts, and again with done: true)
// options.test holds switches for tests and measurements:
//   { mock: use the mock API, settings: Claude Code settings (~/.claude/settings.json), env: extra environment variables,
//     askTrust: show the folder trust prompt every time, memoryMiB, disk: LazyDisk options, kernel: more createKernel options,
//     fetchImpl: a function to use instead of fetch() for API calls }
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
  const image = parts.distro;
  const distro = {
    size: image.length, readOnly: true,
    read(off, views) { for (const v of views) { v.set(image.subarray(off, off + v.length)); off += v.length; } },
    write() { throw new Error("read-only"); },
  };
  // The disk with Claude Code on it. It is inflated piece by piece as the guest reads it; writes go to an overlay in
  // memory, so reloading the page gives the original disk back.
  const diskImage = parseImage(parts.disk);
  const disk = new LazyDisk(diskImage, test.disk);
  const vm = await createKernel({
    kernel: parts.kernel, distro, disks: [disk], memoryMiB: test.memoryMiB ?? 2048,
    mounts: test.workOnDisk ? {} : { [WORK]: work }, // test.workOnDisk: keep ~/work on the guest's disk instead (for comparison; nothing is saved)
    commands: { "api-bridge": apiBridge({ upstream: API, getKey: () => key, log: onBridge, ...(test.fetchImpl ? { fetchImpl: test.fetchImpl } : test.mock ? { fetchImpl: mockApi() } : {}) }) },
    log,
    ...test.kernel,
  });
  const listener = await vm.spawn(...BRIDGE_LISTEN, { pty: false });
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
  await vm.exec("sh", ["-c", "cat > /home/user/.claude.json"], { input: JSON.stringify(config) });
  if (test.settings) await vm.exec("sh", ["-c", "mkdir -p /home/user/.claude && cat > /home/user/.claude/settings.json"], { input: JSON.stringify(test.settings) });
  const kernelVersion = (await vm.exec("uname", ["-r"])).stdout.trim();

  const claudeEnv = {
    ANTHROPIC_BASE_URL: BRIDGE_URL,          // point the API at the bridge
    ANTHROPIC_AUTH_TOKEN: "set-in-the-page", // a placeholder; the bridge puts in the real key
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    // Claude Code runs commands in bash or zsh only; Alpine's own shell is BusyBox sh. scripts/mkdisk.mjs installs bash.
    SHELL: "/bin/bash",
    // Turn off the JIT of Claude Code's JavaScript engine. The CPU is emulated here, so a JIT that rewrites machine code
    // while running causes more retranslation and ends up slower. Measured 2026-12-06 with the JIT on: the input screen
    // came 0.7 s later, a key echoed in 123 ms instead of 90, and the second request started after 1.1 s instead of 0.5.
    BUN_JSC_useJIT: "0",
    ...test.env,
  };

  return {
    info: { claudeVersion: diskImage.claudeVersion ?? "", kernelVersion },
    setKey(value) { key = value; },

    // Start a program on a terminal: a login shell when kind is "shell", otherwise Claude Code. Both start in the work folder.
    // Output goes to onOutput(bytes); onEnded() is called when it exits.
    async spawn(kind, { cols, rows }, onOutput, onEnded) {
      const proc = kind === "shell"
        ? await vm.spawn(undefined, undefined, { cwd: WORK, cols, rows })
        : await vm.spawn("claude", [], { cwd: WORK, cols, rows, env: claudeEnv });
      proc.output.pipeTo(new WritableStream({ write: onOutput })).catch(() => {});
      proc.ended.then(onEnded, onEnded);
      return {
        write: (data) => { proc.write(data).catch(() => {}); },
        resize: (c, r) => proc.resize(c, r),
        kill: (signal) => proc.kill(signal), // e.g. "STOP" and "CONT" to pause and resume
      };
    },

    // Run one command in the work folder and return what it printed.
    async exec(script) { const r = await vm.exec("sh", ["-lc", script], { cwd: WORK }); return (r.stdout + r.stderr).trim(); },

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
  };
}
