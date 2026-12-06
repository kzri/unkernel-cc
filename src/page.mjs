// Claude Code in a single HTML file. No server and no install: it opens straight from disk (file://).
//  1. The page opens on an API key screen. Behind it, the embedded Linux and Claude Code start right away.
//  2. Once the key is accepted the key screen goes away. Under it is a 7:3 split:
//       left = Claude Code / top right = the work folder (~/work) / bottom right = a Linux shell
// What is kept (in this browser; every page opened from file:// shares the same storage):
//  - the contents of ~/work -> IndexedDB "unkernel-cc"
//  - the API key, when started with "Save key" checked -> localStorage, unencrypted and readable by other local HTML files.
//    Next time it is prefilled, but nothing starts until Start is pressed. Starting with the box unchecked discards the saved key.
// Linux runs in a Web Worker (worker.mjs); on the page thread it would compete with rendering.
// The guest has no network. Only Claude Code's API calls are forwarded, by bridge.mjs, to fetch().
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { API, createMachine } from "./vm.mjs";

const params = new URLSearchParams(location.search);
const SELFTEST = params.get("selftest");            // "1": functional check, "perf": timing
const INLINE = params.get("mode") === "inline";     // run without the Worker (for comparison, and as the fallback)
const $ = (id) => document.getElementById(id);
const message = (text, cls = "") => { $("msg").textContent = text; $("msg").className = cls; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unpack = async (id) => {
  const b64 = $(id).textContent.trim();
  const blob = await (await fetch("data:application/octet-stream;base64," + b64)).blob();
  return new Uint8Array(await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
};
// Switches for testing: ?mock=1 uses the mock API, ?settings={...} sets Claude Code settings, ?env={...} adds environment variables
const TEST = {
  mock: params.get("mock") === "1",
  settings: params.get("settings") ? JSON.parse(params.get("settings")) : null,
  env: { ...(params.get("jit") === "1" ? { BUN_JSC_useJIT: "1" } : {}), ...(params.get("env") ? JSON.parse(params.get("env")) : {}) },
  askTrust: params.get("trust") === "ask", // show Claude Code's folder trust prompt every time, as it does by default
};
const ASSUME_KEY_OK = params.get("assumeKeyOk") === "1"; // for tests: accept the key without asking the API

// ---- Saving the work folder (IndexedDB: path -> { type, mode, data, target }) ----
const DB_NAME = "unkernel-cc";
const KEY_STORE = "unkernel-cc:api-key";
const idb = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
let db = null;
async function loadFiles() {
  const open = indexedDB.open(DB_NAME, 1);
  open.onupgradeneeded = () => open.result.createObjectStore("work");
  db = await idb(open);
  const store = db.transaction("work").objectStore("work");
  const [paths, values] = await Promise.all([idb(store.getAllKeys()), idb(store.getAll())]);
  paths.forEach((path, i) => indexPut(path, values[i]));
  renderSoon();
  return paths.map((path, i) => [path, values[i]]); // key order = parents first
}
const index = new Map(); // for the work folder listing: path -> { type, size }
const indexPut = (path, f) => index.set(path, { type: f.type, size: f.data?.byteLength ?? 0 });
let saving = Promise.resolve();
let saveFailed = false;
function saveFiles(puts, dels) { // write the batches one at a time, in the order they arrive
  for (const path of dels) for (const known of [...index.keys()]) if (known === path || known.startsWith(path + "/")) index.delete(known);
  for (const [path, f] of puts) indexPut(path, f);
  renderSoon();
  saving = saving.then(() => new Promise((resolve) => {
    const tx = db.transaction("work", "readwrite");
    const store = tx.objectStore("work");
    for (const path of dels) { store.delete(path); store.delete(IDBKeyRange.bound(path + "/", path + "/\uffff")); }
    for (const [path, f] of puts) store.put(f, path);
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => { if (!saveFailed) console.error("Could not save the work folder:", tx.error); saveFailed = true; resolve(); };
  }));
}
const savedKey = () => { try { return localStorage.getItem(KEY_STORE) ?? ""; } catch { return ""; } };
const bridgeLog = []; // API calls that went through the bridge (for tests)
const onBridge = (entry) => { bridgeLog.push({ ...entry, at: performance.now() }); console.log("[bridge]", JSON.stringify(entry)); };

// ---- The Linux in the Worker, behind the same interface as one on the page thread ----
async function workerMachine(parts, files) {
  const url = URL.createObjectURL(new Blob([$("worker-src").textContent], { type: "text/javascript" }));
  const worker = new Worker(url);
  const handlers = new Map(); // terminal id -> { onOutput, onEnded }
  const execs = new Map(); // exec id -> whoever waits for the result
  const waiting = new Map(); // message type -> whoever waits for it
  let lastId = 0;
  const expect = (type, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker: no "${type}" within ${ms} ms`)), ms);
    waiting.set(type, (m) => { clearTimeout(timer); resolve(m); });
    waiting.set("error", (m) => { clearTimeout(timer); reject(new Error(`worker (${m.during}): ${m.message}`)); });
  });
  worker.onerror = (e) => waiting.get("error")?.({ during: "load", message: e.message || "failed to start" });
  worker.onmessage = ({ data: m }) => {
    if (m.type === "output") handlers.get(m.id)?.onOutput(m.bytes);
    else if (m.type === "ended") { const h = handlers.get(m.id); handlers.delete(m.id); h?.onEnded(); }
    else if (m.type === "bridge") onBridge(m.entry);
    else if (m.type === "files") saveFiles(m.puts, m.dels);
    else if (m.type === "execResult") { execs.get(m.id)?.(m.text); execs.delete(m.id); }
    else if (waiting.has(m.type)) waiting.get(m.type)(m);
    else if (m.type === "error") console.error("[worker]", m.during, m.message);
  };
  try {
    await expect("ready", 8000);
  } catch (err) { worker.terminate(); throw err; } // nothing has been transferred yet, so the fallback can still be used
  worker.postMessage(
    { type: "boot", test: TEST, files, kernel: parts.kernel.buffer, distro: parts.distro.buffer, disk: parts.disk.buffer },
    [parts.kernel.buffer, parts.distro.buffer, parts.disk.buffer], // transferred, not copied (400 MB)
  );
  await expect("booted", 120000);
  return {
    mode: "worker",
    setKey: (key) => worker.postMessage({ type: "key", key }),
    exec: (script) => new Promise((resolve) => { const id = execs.size + 1 + Math.random(); execs.set(id, resolve); worker.postMessage({ type: "exec", id, script }); }),
    async spawn(kind, size, onOutput, onEnded) {
      const id = ++lastId;
      handlers.set(id, { onOutput, onEnded });
      worker.postMessage({ type: "spawn", id, kind, ...size });
      return {
        write: (data) => worker.postMessage({ type: "input", id, data }),
        resize: (cols, rows) => worker.postMessage({ type: "resize", id, cols, rows }),
        kill: () => worker.postMessage({ type: "kill", id }),
      };
    },
  };
}

// ---- Both terminals are open from the start (hidden under the key screen): Claude Code on the left, a shell at the bottom right ----
const openTerminal = (el, fontSize) => {
  const t = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace', fontSize, cursorBlink: true,
    theme: { background: "#0b0d11", foreground: "#e6e8ec", cursor: "#7dd3a8" },
  });
  const f = new FitAddon();
  t.loadAddon(f);
  t.open(el);
  f.fit();
  new ResizeObserver(() => f.fit()).observe(el);
  return [t, f];
};
const [term, fit] = openTerminal($("term"), 14);
const [shellTerm] = openTerminal($("shell"), 12);
window.term = term;

let machine = null;
let claude = null;
let tap = null; // for tests: receives the raw output
async function launch() { // start Claude Code and connect it to the terminal
  $("ended").hidden = true;
  term.reset();
  claude = await machine.spawn("claude", { cols: term.cols, rows: term.rows }, (bytes) => { term.write(bytes); tap?.(bytes); }, () => {
    claude = null;
    $("ended").hidden = false; // once it exits, offer to start it again
    $("forget").hidden = !savedKey();
    if ($("gate").hidden) $("again").focus();
  });
}
term.onData((data) => claude?.write(data));
term.onResize(({ cols, rows }) => claude?.resize(cols, rows));
$("again").addEventListener("click", async () => { await launch(); term.focus(); });

// Bottom right: a Linux shell that starts in the work folder. When it exits, open a new one.
let shell = null;
let shellTap = null; // for tests
async function launchShell() {
  shell = await machine.spawn("shell", { cols: shellTerm.cols, rows: shellTerm.rows }, (bytes) => { shellTerm.write(bytes); shellTap?.(bytes); }, () => {
    shell = null;
    setTimeout(launchShell, 300);
  });
}
shellTerm.onData((data) => shell?.write(data));
shellTerm.onResize(({ cols, rows }) => shell?.resize(cols, rows));

// ---- Top right: the work folder listing, redrawn as change notifications (saveFiles) arrive ----
const HEAVY = new Set([".git", "node_modules", "target", "__pycache__", ".venv"]); // folders that start collapsed
const collapsed = new Set();
const seenDirs = new Set();
let renderTimer = 0;
function renderSoon() { renderTimer ||= setTimeout(renderTree, 120); }
const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function renderTree() {
  renderTimer = 0;
  const children = new Map(); // parent path -> [name, path, info]
  for (const [path, info] of index) {
    const cut = path.lastIndexOf("/");
    const parent = path.slice(0, cut) || "/";
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push([path.slice(cut + 1), path, info]);
  }
  const rows = [];
  const walk = (dir, depth) => {
    const list = (children.get(dir) ?? []).sort((a, b) => (a[2].type === "dir") !== (b[2].type === "dir") ? (a[2].type === "dir" ? -1 : 1) : a[0].localeCompare(b[0]));
    for (const [name, path, info] of list) {
      const row = document.createElement("button");
      row.className = "row";
      row.dataset.path = path;
      row.style.paddingLeft = `${10 + depth * 14}px`;
      row.title = path.slice(1);
      const label = document.createElement("span");
      label.className = "name";
      if (info.type === "dir") {
        if (!seenDirs.has(path)) { seenDirs.add(path); if (HEAVY.has(name)) collapsed.add(path); }
        const open = !collapsed.has(path);
        row.dataset.dir = "1";
        row.classList.add("dir");
        row.setAttribute("aria-expanded", String(open));
        label.textContent = `${open ? "▾" : "▸"} ${name}/`;
        row.append(label);
        rows.push(row);
        if (open) walk(path, depth + 1);
      } else {
        label.textContent = info.type === "symlink" ? `${name} →` : name;
        const size = document.createElement("span");
        size.className = "size";
        size.textContent = info.type === "file" ? sizeText(info.size) : "";
        row.append(label, size);
        rows.push(row);
      }
    }
  };
  walk("/", 0);
  $("tree").replaceChildren(...rows);
  $("empty").hidden = rows.length > 0;
  const files = [...index.values()].filter((i) => i.type !== "dir").length;
  $("count").textContent = index.size ? `${files} file${files === 1 ? "" : "s"}` : "";
}
// Clicking a file shows its contents (read from what was saved) and offers a download.
let viewing = null; // { path, bytes }
async function openFile(path) {
  await saving;
  const f = await idb(db.transaction("work").objectStore("work").get(path));
  if (!f || f.type !== "file") return;
  viewing = { path, bytes: f.data };
  $("viewer-name").textContent = path.slice(1);
  let text = null;
  if (f.data.byteLength <= 512 * 1024) { try { text = new TextDecoder("utf-8", { fatal: true }).decode(f.data); } catch { /* not text */ } }
  $("viewer-text").textContent = text ?? `Can't preview this file (${f.data.byteLength > 512 * 1024 ? "too large" : "not text"}, ${sizeText(f.data.byteLength)}). Use Download.`;
  $("viewer-text").classList.toggle("note", text === null);
  $("viewer").hidden = false;
  $("tree-wrap").hidden = true;
}
$("tree").addEventListener("click", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  if (row.dataset.dir) { collapsed.has(row.dataset.path) ? collapsed.delete(row.dataset.path) : collapsed.add(row.dataset.path); renderTree(); }
  else openFile(row.dataset.path);
});
$("viewer-back").addEventListener("click", () => { $("viewer").hidden = true; $("tree-wrap").hidden = false; viewing = null; });
$("viewer-save").addEventListener("click", () => {
  if (!viewing) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([viewing.bytes]));
  a.download = viewing.path.split("/").pop();
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

// ---- Start in the background: Linux, then Claude Code, while the user types the key ----
const t0 = performance.now();
const started = (async () => {
  const [kernel, distro, disk, files] = await Promise.all([unpack("kernel"), unpack("distro"), unpack("disk"), loadFiles()]);
  const parts = { kernel, distro, disk };
  if (!INLINE) {
    try { machine = await workerMachine(parts, files); }
    catch (err) { if (parts.kernel.buffer.byteLength === 0) throw err; console.warn("The worker could not start; running on the page thread instead:", err); }
  }
  machine ??= { mode: "inline", ...(await createMachine(parts, { onBridge, test: TEST, files, onFiles: saveFiles, log: (m) => console.log("[unkernel]", m) })) };
  await Promise.all([launch(), launchShell()]);
})();
started.then(
  () => { $("boot").textContent = `Ready (${((performance.now() - t0) / 1000).toFixed(1)} s)`; },
  (err) => { console.error(err); $("boot").textContent = `Failed to start: ${err?.message ?? err}`; $("boot").classList.add("warn"); },
);

// ---- Checking the key: ask for one entry of the model list and see whether the key is accepted ----
// Returns { state: "ok" | "invalid" | "error", detail }. "error" means there was no response at all; detail says why.
async function verify(candidate) {
  if (ASSUME_KEY_OK) return { state: "ok" };
  let detail = "";
  for (let attempt = 0; attempt < 2; attempt++) { // retry once, in case the failure was transient
    if (attempt) await sleep(1000);
    try {
      const res = await fetch(`${API}/v1/models?limit=1`, {
        headers: { "x-api-key": candidate, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
      });
      return { state: res.status === 401 ? "invalid" : "ok" }; // anything but 401 (overload, limits, ...) is left for Claude Code to report
    } catch (err) {
      detail = `${navigator.onLine ? "" : "this browser is offline; "}${err?.name ?? "Error"}: ${err?.message ?? err}`;
    }
  }
  return { state: "error", detail };
}
// Strip the whitespace, line breaks and invisible characters that come along with a paste
const cleanKey = (raw) => raw.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, "");

// The key is settled: save it (if the box is checked), remove the key screen and reveal Claude Code
async function begin(candidate) {
  try {
    if ($("remember").checked) localStorage.setItem(KEY_STORE, candidate);
    else localStorage.removeItem(KEY_STORE);
  } catch (err) { console.warn("Could not save the key:", err); }
  $("key").value = ""; // do not leave it in the field
  $("key").disabled = $("go").disabled = true;
  $("skip").hidden = true;
  message("Starting…");
  try {
    await started;
    machine.setKey(candidate);
    $("gate").hidden = true;
    $("forget").hidden = !savedKey();
    fit.fit();
    term.focus();
  } catch (err) {
    message(`Failed to start: ${err?.message ?? err}`, "warn");
  }
}
$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const candidate = cleanKey($("key").value);
  if (!candidate) return;
  $("skip").hidden = true;
  // Characters that cannot go in an HTTP header (non-ASCII) make the browser refuse before sending; report that separately from a connection failure.
  if (/[^\x21-\x7e]/.test(candidate)) {
    $("key").select();
    return message("The key contains characters that can't be used. Copy and paste it again.", "warn");
  }
  $("key").disabled = $("go").disabled = true;
  message("Checking key…");
  const { state, detail } = await verify(candidate);
  if (state === "ok") return begin(candidate);
  $("key").disabled = $("go").disabled = false;
  if (state === "invalid") {
    $("key").select();
    return message("This key was rejected. Check it and try again.", "warn");
  }
  // No response: show the reason as is, and leave a way to continue without the check
  message(`No response from api.anthropic.com (${detail}). Check your network and try again.`, "warn");
  $("skip").hidden = false;
});
$("skip").addEventListener("click", () => { const candidate = cleanKey($("key").value); if (candidate && !/[^\x21-\x7e]/.test(candidate)) begin(candidate); });

// ---- A saved key is only put in the field; starting always takes a press of Start ----
// If the box is unchecked when Start is pressed, the saved key is discarded (in begin()).
if (savedKey()) {
  $("key").value = savedKey();
  $("remember").checked = true;
  message("Saved key loaded. Press Start.");
  $("go").focus();
} else $("key").focus();

// ---- Controls shown after exit: remove what was saved ----
$("forget").addEventListener("click", () => { localStorage.removeItem(KEY_STORE); location.reload(); }); // next time starts at the key screen
let armed = 0;
$("wipe").addEventListener("click", async () => { // takes two presses, to guard against a slip
  if (!armed) {
    $("wipe").textContent = "Press again to clear the work folder";
    armed = setTimeout(() => { armed = 0; $("wipe").textContent = "Clear work folder"; }, 4000);
    return;
  }
  await saving;
  await new Promise((resolve) => { const tx = db.transaction("work", "readwrite"); tx.objectStore("work").clear(); tx.oncomplete = tx.onerror = resolve; });
  location.reload();
});

// ---- ?selftest=...: automated checks. No real key is available, so a fake one is used and the 401 from the API proves the path ----
if (SELFTEST) (async () => {
  const report = [];
  // Text written to the screen, without styling. Spaces are sometimes drawn as cursor moves, so patterns allow them to be missing.
  let text = "";
  const decoder = new TextDecoder();
  tap = (bytes) => { text += decoder.decode(bytes, { stream: true }).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]/g, ""); };
  const until = async (re, ms, from = 0) => { const t = performance.now(); while (performance.now() - t < ms) { if (re.test(text.slice(from))) return true; await sleep(20); } return false; };
  const calls = () => bridgeLog.map((e) => `${e.method} ${e.path.split("?")[0]} -> ${e.status ?? e.error}`).join(" ; ") || "(none)";
  const countSaved = async () => { await sleep(900); await saving; return (await idb(db.transaction("work").objectStore("work").getAllKeys())).join(" "); };
  try {
    if (SELFTEST === "persist1") { // persistence 1/2: write to the work folder, save the key, stop
      await started;
      report.push("work folder at start: " + JSON.stringify(await machine.exec("ls -A")));
      report.push(await machine.exec("mkdir -p sub/deep && echo hello > sub/deep/a.txt && chmod 755 sub/deep/a.txt && ln -s sub/deep/a.txt link && echo keep > b.txt && echo temp > gone.txt && rm gone.txt && mv b.txt c.txt && df -h . | tail -1 | tr -s ' ' | cut -d' ' -f1,6 && echo written"));
      report.push("saved paths: " + await countSaved());
      $("remember").checked = true;
      await begin("invalid-dummy-key");
      report.push("key saved: " + (savedKey() === "invalid-dummy-key") + "; key screen hidden: " + $("gate").hidden);
      await sleep(2500); // let the browser flush its storage
      $("out").textContent = report.join("\n"); document.title = "DONE"; return;
    }
    if (SELFTEST === "persist2") { // persistence 2/2: reopen; the key is prefilled and the folder contents are back
      await started; await sleep(1500);
      report.push(`reopened: key screen shown = ${!$("gate").hidden}; field prefilled = ${$("key").value === savedKey() && !!savedKey()}; checkbox = ${$("remember").checked}; ${$("msg").textContent}`);
      $("key-form").requestSubmit(); await sleep(1200); // press Start
      report.push("after pressing start: key screen hidden = " + $("gate").hidden + "; key still saved = " + !!savedKey() + "; field cleared = " + ($("key").value === ""));
      report.push("files are back: " + (await machine.exec("cat sub/deep/a.txt; readlink link; cat link; stat -c %a sub/deep/a.txt; cat c.txt; ls -A | tr '\\n' ' '")).replace(/\n/g, " | "));
      await machine.exec("rm -rf sub link && echo new > d.txt");
      report.push("after deleting sub/ and link, saved paths: " + await countSaved());
      claude.kill(); await sleep(1500);
      report.push("ended panel: shown = " + !$("ended").hidden + "; 'forget key' button shown = " + !$("forget").hidden);
      $("out").textContent = report.join("\n"); document.title = "DONE"; return;
    }
    if (SELFTEST === "layout") { // the split screen: width ratio, listing, file preview, shell
      await started;
      $("remember").checked = false; await begin("invalid-dummy-key"); await sleep(500);
      const w = (id) => $(id).getBoundingClientRect().width;
      report.push(`left : right = ${(w("left") / (w("left") + w("right")) * 10).toFixed(1)} : ${(w("right") / (w("left") + w("right")) * 10).toFixed(1)}; Claude ${term.cols}x${term.rows}, shell ${shellTerm.cols}x${shellTerm.rows}`);
      let shellText = ""; const dec = new TextDecoder();
      shellTap = (bytes) => { shellText += dec.decode(bytes, { stream: true }); };
      shell.write("mkdir -p src && echo 'print(6*7)' > src/main.py && echo '# notes' > README.md && python3 --version 2>&1 | head -1; echo SHELL-$((6*7)); pwd\n");
      const t = performance.now(); while (!/SHELL-42/.test(shellText) && performance.now() - t < 15000) await sleep(100);
      report.push("shell runs commands in the work folder: " + /SHELL-42/.test(shellText) + " / pwd " + (/\/home\/user\/work/.test(shellText)));
      await sleep(1200);
      report.push("listing: " + [...$("tree").querySelectorAll(".row")].map((r) => r.textContent.replace(/\s+/g, " ").trim()).join(" | ") + " / count " + $("count").textContent);
      [...$("tree").querySelectorAll(".row")].find((r) => r.dataset.path === "/src/main.py").click(); await sleep(800);
      report.push("click a file: viewer shown = " + !$("viewer").hidden + " / " + $("viewer-name").textContent + " / " + JSON.stringify($("viewer-text").textContent));
      $("viewer-back").click();
      shell.write("rm README.md; exit\n"); await sleep(2000);
      report.push("after rm and exit: listing = " + [...$("tree").querySelectorAll(".row")].map((r) => r.textContent.replace(/\s+/g, " ").trim()).join(" | ") + "; shell restarted = " + !!shell);
      report.push("Claude Code is running on the left: " + (await until(/auto\s*mode\s*on/, 60000)));
      await machine.exec("rm -rf src"); await sleep(900);
      $("out").textContent = report.join("\n"); document.title = "DONE"; return;
    }
    if (SELFTEST === "wipe") { // the controls that remove saved data. They reload the page, so the stage is kept in sessionStorage
      await started; await sleep(1500);
      const stage = sessionStorage.getItem("stage") ?? "0";
      const prefilled = $("key").value !== "";
      if (stage === "1") $("remember").checked = false; // start with the box unchecked -> the saved key should be discarded
      if (prefilled) { $("key-form").requestSubmit(); await sleep(1200); }
      const note = `stage ${stage}: field was prefilled = ${prefilled}; after start: key screen hidden = ${$("gate").hidden}; saved key = ${!!savedKey()}; files = ${JSON.stringify(await machine.exec("ls -A | tr '\\n' ' '"))}`;
      sessionStorage.setItem("log", (sessionStorage.getItem("log") ?? "") + note + "\n");
      sessionStorage.setItem("stage", String(Number(stage) + 1));
      if (stage === "0") { $("wipe").click(); await sleep(200); $("wipe").click(); return; }   // clear the work folder -> reload
      if (stage === "1") { location.reload(); return; }                                        // after starting unchecked -> reload and see that the field is empty
      $("out").textContent = sessionStorage.getItem("log"); document.title = "DONE"; return;
    }
    $("remember").checked = false; // the other checks do not save the key
    if (SELFTEST !== "perf") {
      report.push("verify(dummy key) = " + JSON.stringify(await verify("invalid-dummy-key")));
      $("key").value = "\uFF4B\uFF45\uFF59\u2026"; // full-width "key…": cannot go in an HTTP header
      $("key-form").requestSubmit(); await sleep(300);
      report.push("non-ASCII key: " + $("msg").textContent);
      const realFetch = window.fetch; // simulate getting no response
      window.fetch = (url, init) => (String(url).startsWith(API) ? Promise.reject(new TypeError("Failed to fetch")) : realFetch(url, init));
      $("key").value = "invalid-dummy-key"; $("key-form").requestSubmit(); await sleep(2500);
      report.push("no response: skip button shown = " + !$("skip").hidden);
      window.fetch = realFetch;
      $("key").value = "invalid-dummy-key"; $("key-form").requestSubmit(); await sleep(1500);
      report.push("a rejected key keeps the key screen: " + !$("gate").hidden + " / " + $("msg").textContent);
    }
    await started;
    report.push(`mode ${machine.mode}; Claude Code ready behind the key screen: ${$("boot").textContent}`);
    const m = {};
    if (TEST.askTrust) { // with the standard prompt: see that it appears, then choose Yes
      report.push("trust prompt shown: " + (await until(/trust\s*this\s*folder/, 90000)));
      await begin("invalid-dummy-key"); await sleep(1000);
      claude.write("\x1b[B"); await sleep(400); claude.write("\r");
    }
    // It should reach the input screen without a trust prompt
    const ready = await until(/auto\s*mode\s*on/, 90000);
    m.pageOpenToInput = ready ? (performance.now() - t0) / 1000 : NaN;
    report.push("trust prompt appeared: " + /trust\s*this\s*folder/.test(text) + "; reached the input screen: " + ready);
    if (!TEST.askTrust) await begin("invalid-dummy-key"); // continue with a fake key, skipping the check
    report.push("only Claude Code is shown: " + ($("gate").hidden && $("ended").hidden));
    await sleep(2500);
    const echo = []; // time from typing a character to seeing it
    for (const ch of "qwxyz") { const from = text.length; const s = performance.now(); claude.write(ch); if (await until(new RegExp(ch), 5000, from)) echo.push(performance.now() - s); await sleep(400); }
    echo.sort((a, b) => a - b); m.keyEchoMs = echo.length ? echo[echo.length >> 1] : NaN;
    for (let round = 1; round <= (SELFTEST === "perf" ? 2 : 1); round++) {
      const n = bridgeLog.length;
      claude.write(round === 1 ? " say pong" : "say pong again"); await sleep(300);
      const sent = performance.now(); const from = text.length; claude.write("\r");
      if (TEST.mock) { // mock API: how well a response streamed over 7.5 s is kept up with
        m[`enterToFirstText${round}`] = (await until(/word0/, 60000, from)) ? (performance.now() - sent) / 1000 : NaN;
        m[`enterToStreamEnd${round}`] = (await until(/END-OF-MOCK/, 120000, from)) ? (performance.now() - sent) / 1000 : NaN;
        const f2 = text.length; const s2 = performance.now(); claude.write("k");
        m[`keyEchoAfter${round}Ms`] = (await until(/k/, 5000, f2)) ? performance.now() - s2 : NaN;
        claude.write("\x7f");
      } else {
        while (bridgeLog.length === n && performance.now() - sent < 90000) await sleep(20);
        m[`enterToApi${round}`] = bridgeLog.length > n ? (bridgeLog[n].at - sent) / 1000 : NaN;
        m[`enterToAnswer${round}`] = (await until(/Not\s*logged\s*in|Invalid\s*API\s*key/, 30000, from)) ? (performance.now() - sent) / 1000 : NaN;
      }
      await sleep(1500);
    }
    report.push("timings: " + Object.entries(m).map(([k, v]) => `${k} ${k.endsWith("Ms") ? v.toFixed(0) + " ms" : v.toFixed(1) + " s"}`).join(" · "));
    report.push("bridge calls: " + calls());
    if (SELFTEST !== "perf" && params.get("keep") !== "1") {
      claude.kill(); await sleep(1500);
      report.push("after exit: 'ended' panel shown = " + !$("ended").hidden);
    }
  } catch (err) { report.push("ERROR " + (err?.stack ?? err)); }
  $("out").textContent = report.join("\n");
  document.title = "DONE";
})();
