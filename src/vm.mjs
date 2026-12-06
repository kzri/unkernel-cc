// The Linux that runs Claude Code: boots from the embedded kernel, Alpine image and Claude Code disk,
// and sets up the bridge to the API (bridge.mjs). Works the same on the page thread and inside a Web Worker.
import { createKernel, CowDisk, MemoryFs, readKwsparse, SparseBase } from "unkernel/web";
import { apiBridge, BRIDGE_LISTEN, BRIDGE_URL, mockApi } from "./bridge.mjs";

export const API = "https://api.anthropic.com";
const WORK = "/home/user/work";

// parts: { kernel, distro, disk }, each a Uint8Array (disk is in kwsparse form)
// The work folder (~/work) lives in this thread's memory (MemoryFs) and is mounted into the guest.
//  files:   what to put there at start: a list of [path, { type: "dir" | "file" | "symlink", mode, data, target }], parents first
//  onFiles: called on every change with (puts, dels) = (what was written, paths that are gone). Saving is the caller's job.
// options.test holds switches: { mock: use the mock API, settings: Claude Code settings (~/.claude/settings.json), env: extra environment variables,
//                             askTrust: show the folder trust prompt every time }
export async function createMachine(parts, { onBridge = () => {}, log = () => {}, test = {}, files = [], onFiles = () => {} } = {}) {
  let key = ""; // the API key. The bridge puts it on requests; the guest never gets it.

  const work = new MemoryFs();
  for (const [path, f] of files) {
    if (f.type === "dir") work.mkdirp(path, { mode: f.mode });
    else if (f.type === "symlink") work.writeLink(path, f.target);
    else work.writeFile(path, f.data, { mode: f.mode });
  }
  // Collect the paths the guest changed and report them together after a short wait (one write causes many notifications)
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
    onFiles(puts, dels);
  };
  const mark = (path) => { if (path !== "/") { dirty.add(path); timer ||= setTimeout(flush, 300); } };
  const markTree = (path) => {
    mark(path);
    if (work.stat(path)?.type === "dir") for (const name of work.list(path)) markTree((path === "/" ? "" : path) + "/" + name);
  };
  work.onChange((c) => { mark(c.path); if (c.type === "rename") markTree(c.to); });

  const image = parts.distro;
  const distro = {
    size: image.length, readOnly: true,
    read(off, views) { for (const v of views) { v.set(image.subarray(off, off + v.length)); off += v.length; } },
    write() { throw new Error("read-only"); },
  };
  // The disk with Claude Code on it. Writes go to an overlay in memory; reloading the page resets it.
  const disk = new CowDisk(SparseBase.fromKwsparse(await readKwsparse(parts.disk)), { store: null });
  const vm = await createKernel({
    kernel: parts.kernel, distro, disks: [disk], memoryMiB: 2048,
    mounts: { [WORK]: work },
    commands: { "api-bridge": apiBridge({ upstream: API, getKey: () => key, log: onBridge, ...(test.mock ? { fetchImpl: mockApi() } : {}) }) },
    log,
  });
  const listener = await vm.spawn(...BRIDGE_LISTEN, { pty: false });
  listener.stdout.cancel(); listener.stderr.cancel();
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

  return {
    setKey(value) { key = value; },
    // Run one command in the work folder (for tests)
    async exec(script) { const r = await vm.exec("sh", ["-lc", script], { cwd: WORK }); return (r.stdout + r.stderr).trim(); },
    // Start a program on a terminal: a login shell when kind is "shell", otherwise Claude Code. Both start in the work folder.
    // Output goes to onOutput(bytes); onEnded() is called when it exits.
    async spawn(kind, { cols, rows }, onOutput, onEnded) {
      const claude = kind === "shell" ? await vm.spawn(undefined, undefined, { cwd: WORK, cols, rows }) : await vm.spawn("claude", [], {
        cwd: WORK, cols, rows,
        env: {
          ANTHROPIC_BASE_URL: BRIDGE_URL,          // point the API at the bridge
          ANTHROPIC_AUTH_TOKEN: "set-in-the-page", // a placeholder; the bridge puts in the real key
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
          // Turn off the JIT of Claude Code's JavaScript engine. The CPU is emulated here, so a JIT that rewrites machine code
          // while running causes more retranslation and ends up slower. Without it, input latency and time to response
          // dropped by 15-25% (measured 2026-12-06; ?jit=1 turns it back on).
          BUN_JSC_useJIT: "0",
          ...test.env,
        },
      });
      claude.output.pipeTo(new WritableStream({ write: onOutput })).catch(() => {});
      claude.ended.then(onEnded, onEnded);
      return {
        write: (data) => { claude.write(data).catch(() => {}); },
        resize: (c, r) => claude.resize(c, r),
        kill: () => claude.kill(),
      };
    },
  };
}
