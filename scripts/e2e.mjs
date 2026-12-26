// End-to-end checks: opens the built dist/unkernel-cc.html from file:// in a headless Chrome with a temporary profile
// and runs the page's own self-test suites (src/selftest.mjs).
//   node scripts/e2e.mjs                 the default suites (no network needed: the API is mocked)
//   node scripts/e2e.mjs smoke files     only these suites
//   node scripts/e2e.mjs live            against the real API with a fake key (expects a 401; needs a network)
//   node scripts/e2e.mjs gateway         a page built for a gateway (API_URL=...), against a stand-in gateway on this computer
//   node scripts/e2e.mjs perf            measurements (add MEMORY=1 or MEMORY=gc for the browser's memory use)
// Environment: CHROME (the browser binary), PAGE (another HTML file), SHOT (a folder to save a screenshot per run),
// SCHEME (light or dark: how the system is set, "light" by default), WINDOW (the window size, "1440,820" by default), VERBOSE=1 (print the detail of passing checks too),
// QUERY (more page switches to add to every load, e.g. QUERY='env={"BUN_JSC_useJIT":"0"}' to compare a setting).
import { execFileSync, execSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const PAGE = process.env.PAGE ?? root("dist/unkernel-cc.html");
const CHROME = process.env.CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdout.on("error", () => {}); // keep going to the cleanup even if the output is closed early (... | head)

// Each suite is one or more page loads. Loads of one suite share a browser profile, so that saved data carries over.
const offline = "mock=1&assumeKeyOk=1";
const SUITES = {
  smoke: [`selftest=smoke&${offline}`],
  layout: [`selftest=layout&${offline}`],
  files: [`selftest=files&${offline}`],
  persist: [`selftest=persist1&${offline}`, `selftest=persist2&${offline}`, `selftest=reset&${offline}`],
  pause: [`selftest=pause&${offline}&pauseAfter=600`],
  inline: [`selftest=smoke&${offline}&mode=inline`], // the fallback without a Worker
  cold: [`selftest=smoke&${offline}&start=cold`],    // without the snapshot: boot Linux and start Pi
  late: [`selftest=gate&${offline}&early=0`],         // without starting the worker while the page loads
  gate: [`selftest=gate&${offline}&fill=1`],
  demo: [`selftest=demo&${offline}${process.env.VIEW ? `&view=${encodeURIComponent(process.env.VIEW)}` : ""}`],
  terminal: [`selftest=terminal&${offline}`],
  many: [`selftest=many&${offline}`],
  live: ["selftest=live"],
  perf: [`selftest=perf&${offline}`],
  gateway: [], // prepared below: it needs a gateway to talk to and a page built for it
};
const DEFAULT = ["smoke", "layout", "files", "terminal", "many", "persist", "pause", "inline", "cold", "late", "gateway"];
// Suites that need something set up first. Returns the page to open, its loads, and what to undo afterwards.
const PREPARE = {
  async gateway() { // start scripts/fake-gateway.mjs and build a page whose API calls go to it; the key is the stand-in's own
    const { startGateway } = await import("./fake-gateway.mjs");
    const gateway = await startGateway();
    const out = "build/gateway.html";
    try {
      execFileSync(process.execPath, [root("scripts/build.mjs")], { env: { ...process.env, API_URL: gateway.url, OUT: out }, stdio: ["ignore", "ignore", "inherit"] });
    } catch (err) { await gateway.close(); throw err; }
    return { page: root(out), loads: [`selftest=gateway&key=${gateway.key}`], done: async () => { await gateway.close(); rmSync(root(out), { force: true }); } };
  },
};

// Open the page with `query` in a fresh browser on `profile`, wait for its self-test and return the result.
async function load(query, profile, shot, page = PAGE) {
  const port = 9400 + Math.floor(Math.random() * 500);
  const chrome = spawn(CHROME, ["--headless=new", `--window-size=${process.env.WINDOW ?? "1440,820"}`, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  const url = `${pathToFileURL(page)}?${query}${process.env.QUERY ? `&${process.env.QUERY}` : ""}`;
  const logs = [];
  try {
    let target;
    for (let i = 0; i < 60 && !target; i++) {
      try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json(); } catch { await sleep(200); }
    }
    if (!target) throw new Error(`could not start ${CHROME}`);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) pending.get(m.id)?.(m);
      else if (m.method === "Target.attachedToTarget") workers.push(m.params.sessionId);
      else if (m.method === "Runtime.exceptionThrown") logs.push("exception: " + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 500));
      else if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) logs.push(`${m.params.type}: ` + m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 400));
    };
    const workers = []; // sessions of the page's workers (the machine runs in one)
    const send = (method, params = {}, sessionId) => new Promise((resolve) => { pending.set(++id, resolve); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.result?.value;
    await send("Runtime.enable");
    await send("Performance.enable");
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: process.env.SCHEME ?? "light" }] });

    const t0 = Date.now();
    let done = false;
    while (Date.now() - t0 < 400_000 && !done) { done = (await evaluate("document.documentElement.dataset.selftest")) === "done"; if (!done) await sleep(250); }
    const text = await evaluate("document.getElementById('selftest-out')?.textContent ?? ''");
    const result = done && text ? JSON.parse(text) : { suite: query, checks: [{ name: "the page finished its self-test", ok: false, detail: `not finished after ${Math.round((Date.now() - t0) / 1000)} s (title "${await evaluate("document.title")}")` }], timings: {}, load: {} };
    result.seconds = (Date.now() - t0) / 1000;

    if (process.env.MEMORY) { // the memory of this browser's processes, and how busy the page's main thread was
      if (process.env.MEMORY === "gc") { // what remains once garbage is collected, on the page and in its workers
        await send("HeapProfiler.collectGarbage");
        for (const session of workers) await send("HeapProfiler.collectGarbage", {}, session);
        await sleep(1500);
      }
      const rss = execSync("ps -axo rss=,command=").toString().split("\n").filter((l) => l.includes(profile)).map((l) => Number(l.trim().split(/\s+/)[0]));
      const metrics = Object.fromEntries((await send("Performance.getMetrics")).result.metrics.map((x) => [x.name, x.value]));
      result.memory = { totalMB: Math.round(rss.reduce((a, b) => a + b, 0) / 1024), largestMB: Math.round(Math.max(...rss) / 1024), processes: rss.length, jsHeapMB: Math.round(metrics.JSHeapUsedSize / 1048576) };
      result.mainThread = { taskSeconds: +metrics.TaskDuration.toFixed(2), scriptSeconds: +metrics.ScriptDuration.toFixed(2), layoutSeconds: +metrics.LayoutDuration.toFixed(2) };
    }
    if (shot) writeFileSync(shot, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
    result.logs = logs.filter((l) => !/status of 401|Failed to load resource/.test(l));
    // Close the browser properly, so that it writes its storage to the profile (the next load of the suite reads it).
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    send("Browser.close");
    await Promise.race([exited, sleep(5000)]);
    return result;
  } finally {
    chrome.kill();
    await sleep(300);
  }
}

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT;
const unknown = wanted.filter((s) => !SUITES[s]);
if (unknown.length) { console.error(`unknown suite: ${unknown.join(", ")} (there are: ${Object.keys(SUITES).join(", ")})`); process.exit(2); }
mkdirSync(root("build"), { recursive: true });
if (process.env.SHOT) mkdirSync(process.env.SHOT, { recursive: true });

let failed = 0, passed = 0;
for (const suite of wanted) {
  const profile = root(`build/chrome-profile-${suite}-${process.pid}`);
  const prepared = await PREPARE[suite]?.();
  const loads = prepared?.loads ?? SUITES[suite];
  try {
    for (const [i, query] of loads.entries()) {
      const shot = process.env.SHOT ? `${process.env.SHOT}/${suite}${loads.length > 1 ? `-${i + 1}` : ""}.png` : null;
      const r = await load(query, profile, shot, prepared?.page);
      console.log(`\n${suite}${loads.length > 1 ? ` ${i + 1}/${loads.length}` : ""}  (${r.suite}${r.mode ? `, ${r.mode}` : ""}${r.start ? `, ${r.start}` : ""}, ${r.seconds.toFixed(1)} s)`);
      for (const c of r.checks) {
        c.ok ? passed++ : failed++;
        console.log(`  ${c.ok ? "✔" : "✖"} ${c.name}${c.detail && (!c.ok || process.env.VERBOSE) ? `\n      ${String(c.detail).replace(/\n/g, "\n      ")}` : ""}`);
      }
      if (Object.keys(r.timings).length) console.log("  timings (ms): " + JSON.stringify(r.timings));
      if (suite === "perf" || process.env.VERBOSE) console.log("  load (ms since navigation start): " + JSON.stringify(r.load));
      if (r.memory) console.log(`  memory: ${r.memory.totalMB} MB in ${r.memory.processes} processes, largest ${r.memory.largestMB} MB, page JS heap ${r.memory.jsHeapMB} MB; main thread busy ${r.mainThread.taskSeconds} s (script ${r.mainThread.scriptSeconds} s, layout ${r.mainThread.layoutSeconds} s)`);
      for (const line of r.logs) console.log("  ! " + line);
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
    await prepared?.done();
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
