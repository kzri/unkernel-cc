// unkernel-cc: Pi in a single HTML file. No server and no install; it opens straight from disk (file://).
//   1. The page opens on a key screen. Behind it the embedded Linux is resumed (or boots) with Pi running.
//   2. Once the key is accepted the key screen goes away: Pi on the left, the work folder (~/work) and a
//      shell on the right, a status bar below.
// Linux runs in a Web Worker (machine.mjs, worker.mjs). The guest has no network; only Pi's API calls are
// forwarded, by bridge.mjs, to fetch(). The real key stays on this side and is never given to the guest.
import { apiHost, isGateway } from "./api.mjs";
import { FileIndex, sizeText } from "./files.mjs";
import { tokenize } from "./highlight.mjs";
import { fileIcon } from "./icons.mjs";
import { cleanKey, keyProblem, verifyKey } from "./key.mjs";
import { splitter } from "./layout.mjs";
import { unpackParts } from "./loader.mjs";
import { startMachine } from "./machine.mjs";
import { tabTitle } from "./osc.mjs";
import { runSelftest } from "./selftest.mjs";
import { savedKey, savedLayout, WorkStore } from "./store.mjs";
import { createTerminal } from "./terminal.mjs";
import { tooltips } from "./tooltip.mjs";
import { API, WORK } from "./vm.mjs";

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (name) => (params.get(name) ? JSON.parse(params.get(name)) : undefined);
// Switches for tests and measurements (scripts/e2e.mjs sets them)
const TEST = {
  mock: params.get("mock") === "1",          // answer API calls from a built-in mock instead of the network
  settings: json("settings"),                // more Pi settings (its settings.json)
  env: json("env") ?? {},                    // more environment variables for Pi
  askTrust: params.get("trust") === "ask",   // let Pi ask before it loads what the work folder brings along, as it does by default
  cold: params.get("start") === "cold",      // boot Linux and start Pi even if the build has a snapshot to resume
};
const INLINE = params.get("mode") === "inline";            // run Linux on the page thread instead of a Worker
const ASSUME_KEY_OK = params.get("assumeKeyOk") === "1";   // for tests: accept the key without asking the API
const PAUSE_AFTER = params.has("pauseAfter") ? Number(params.get("pauseAfter")) : 20000; // ms hidden before pausing; 0 = never
const timeline = { scriptStart: performance.now() };       // ms since navigation start, for measurements

// ---- Status bar and startup progress ----
// note: a short message that goes away by itself; link: the address under the pointer, shown while it is there
const status = { phase: "starting", detail: "Unpacking", inflight: 0, requests: 0, last: null, save: "saved", paused: false, note: null, link: null };
const SPARK = 16;      // API calls drawn in the status bar, the newest on the right
const recent = [];     // their durations in ms, and whether they failed: [ms, failed]
let sparkDrawn = -1;   // the request count the bars were last drawn for
const index = new FileIndex();
let statusFrame = 0;
const renderStatusSoon = () => { statusFrame ||= requestAnimationFrame(renderStatus); };
function renderStatus() {
  statusFrame = 0;
  const [state, text] = status.phase === "error" ? ["error", status.detail]
    : status.phase === "ended" ? ["ended", "Pi exited"]
    : status.phase !== "ready" ? ["starting", status.detail]
    : status.paused ? ["paused", "Paused while hidden"]
    : status.inflight ? ["working", "Waiting for the API"] : ["ready", "Ready"];
  $("st-state").dataset.state = document.body.dataset.state = state; // the body too: the top bar shows work in progress
  $("st-state-text").textContent = text;
  const last = status.last;
  $("st-api-text").textContent = !status.requests ? ""
    : `API ${last ? `${last.error ? "failed" : last.status} in ${last.ms < 1000 ? `${last.ms} ms` : `${(last.ms / 1000).toFixed(1)} s`}` : "…"} · ${status.requests} request${status.requests === 1 ? "" : "s"}`;
  $("st-api").classList.toggle("warn", !!last && (!!last.error || last.status >= 400));
  $("st-api").hidden = !status.requests;
  if (sparkDrawn !== recent.length + status.requests) { // a bar per call: its height says how long it took (0.1 s to 30 s, on a log scale)
    sparkDrawn = recent.length + status.requests;
    $("st-api-spark").replaceChildren(...recent.map(([ms, failed]) => {
      const bar = document.createElement("i");
      bar.style.height = `${Math.round(Math.min(1, Math.max(.12, Math.log10(Math.max(ms, 100) / 100) / 2.5)) * 100)}%`;
      if (failed) bar.className = "bad";
      return bar;
    }));
  }
  const files = index.fileCount;
  $("st-files").textContent = `${files} file${files === 1 ? "" : "s"}${files ? ` · ${sizeText(index.totalBytes)}` : ""} · ${{ saving: "Saving…", saved: "Saved", failed: "Not saved" }[status.save]}`;
  $("st-files").classList.toggle("warn", status.save === "failed");
  $("st-note").textContent = status.link ? `Open ${status.link}` : status.note?.text ?? "";
  $("st-note").classList.toggle("warn", !status.link && !!status.note?.warn);
}
let noteTimer = 0;
function note(text, { warn = false, ms = 4000 } = {}) {
  status.note = { text, warn };
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { status.note = null; renderStatusSoon(); }, ms);
  renderStatusSoon();
}
function setBoot(text, percent, state = "running") { // startup on the key screen: a line of text and a bar
  $("boot").textContent = text;
  $("boot-bar").style.width = `${percent}%`;
  $("boot-progress").setAttribute("aria-valuenow", String(percent));
  $("system").dataset.state = state; // running, done or failed
}
// What is running, after it: how long it took to be ready, and the versions once the machine is there.
function renderFacts() {
  const facts = [];
  if (timeline.agentReady) facts.push(`${machine?.info.start === "restored" ? "Resumed" : "Started"} in ${(timeline.agentReady / 1000).toFixed(1)} s`);
  if (machine) facts.push(`Pi ${machine.info.agentVersion}`, `Linux ${machine.info.kernelVersion}`);
  $("boot-facts").textContent = facts.join(", ");
}
const setLabel = (id, text) => { $(id).querySelector(".label").textContent = text; }; // a button with an icon: its words
const icon = (name, cls = "") => { const i = document.createElement("i"); i.className = `i i-${name} ${cls}`; return i; };
function setPhase(phase, detail = "") {
  status.phase = phase; status.detail = detail;
  renderStatusSoon();
}

// ---- The clipboard ----
// Used for what a program in a terminal asks to copy (Pi, when text is selected with the mouse) and for
// the Copy button of the file viewer. The outcome is always shown, so that nothing is copied unnoticed.
async function copy(text) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch { // not allowed here (no focus, no permission): the older way, which works inside a click or key press
    const active = document.activeElement;
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(area);
    area.select();
    try { ok = document.execCommand("copy"); } catch { /* not allowed either */ }
    area.remove();
    active?.focus?.();
  }
  const count = [...text].length;
  if (ok) note(`Copied ${count.toLocaleString("en")} character${count === 1 ? "" : "s"}`);
  else note("The browser did not allow copying. Click the page and try again.", { warn: true, ms: 6000 });
  return ok;
}

// ---- API calls reported by the bridge ----
const bridgeLog = []; // responses, for tests
function onBridge(entry) {
  if (entry.phase === "request") { status.inflight++; status.requests++; }
  else if (entry.phase === "response") bridgeLog.push({ ...entry, at: performance.now() });
  else { // done or error
    status.inflight = Math.max(0, status.inflight - 1); status.last = entry;
    recent.push([entry.ms ?? 0, !!entry.error || entry.status >= 400]);
    if (recent.length > SPARK) recent.shift();
  }
  renderStatusSoon();
}

// ---- The work folder: saved in this browser, listed on the right ----
const store = new WorkStore();
store.onState = (state) => { status.save = state; renderStatusSoon(); };
const MAX_ROWS = 2000;         // rows drawn at most; a folder with more than that is better looked at in the shell
const FRESH_MS = 4000;         // how long a changed file stays highlighted
const changedAt = new Map();   // path -> when it last changed (the file and the folders above it)
function onFiles(puts, dels) {
  index.apply(puts, dels);
  store.save(puts, dels);
  const now = performance.now();
  for (const [path, f] of puts) {
    if (f.type === "dir") continue;
    for (let p = path; p; p = p.slice(0, p.lastIndexOf("/"))) changedAt.set(p, now);
  }
  if (viewing) { // keep the open file current
    const put = puts.findLast(([path]) => path === viewing.path);
    if (put?.[1].type === "file") showFile(viewing.path, put[1].data);
    else if (!index.get(viewing.path)) showGone();
  }
  renderTreeSoon();
  renderStatusSoon();
}
let treeTimer = 0;
const renderTreeSoon = () => { treeTimer ||= setTimeout(renderTree, 100); };
function renderTree() {
  treeTimer = 0;
  const tree = $("tree");
  const focused = tree.contains(document.activeElement) ? document.activeElement.dataset.path : null;
  const all = index.rows();
  const now = performance.now();
  const keepTab = all.some((r, i) => i < MAX_ROWS && r.path === focused) ? focused : all[0]?.path; // the one row Tab stops at
  const rows = all.slice(0, MAX_ROWS).map((r) => {
    const row = document.createElement("button");
    row.className = `row ${r.type}`;
    row.dataset.path = r.path;
    row.title = r.path.slice(1);
    row.style.setProperty("--depth", String(r.depth));
    row.setAttribute("role", "treeitem");
    row.setAttribute("aria-level", String(r.depth + 1));
    row.tabIndex = r.path === keepTab ? 0 : -1;
    const age = now - (changedAt.get(r.path) ?? -Infinity);
    if (age < FRESH_MS) { row.classList.add("fresh"); row.style.animationDelay = `${-Math.round(age)}ms`; } // continues where it was
    const twist = document.createElement("span");
    twist.className = "twist";
    const name = document.createElement("span");
    name.className = "name";
    if (r.type === "dir") {
      row.setAttribute("aria-expanded", String(r.open)); // the style sheet turns the twist with it
      name.textContent = r.name;
      row.append(twist, icon(r.open ? "folder-open" : "folder", "fi"), name);
    } else {
      name.textContent = r.type === "symlink" ? `${r.name} →` : r.name;
      const [shape, kind] = r.type === "symlink" ? ["link", "link"] : fileIcon(r.name);
      const mark = icon(shape, "fi");
      mark.dataset.kind = kind;
      const size = document.createElement("span");
      size.className = "size";
      size.textContent = r.type === "file" ? sizeText(r.size) : "";
      row.append(twist, mark, name, size);
    }
    return row;
  });
  if (all.length > MAX_ROWS) {
    const more = document.createElement("p");
    more.className = "more";
    more.textContent = `${(all.length - MAX_ROWS).toLocaleString("en")} more not shown. Collapse a folder, or use the shell.`;
    rows.push(more);
  }
  tree.replaceChildren(...rows);
  if (focused) tree.querySelector('.row[tabindex="0"]')?.focus({ preventScroll: true });
  $("empty").hidden = rows.length > 0;
  for (const [path, at] of changedAt) if (now - at > FRESH_MS) changedAt.delete(path);
}
function activateRow(row) {
  if (row.classList.contains("dir")) { index.toggle(row.dataset.path); renderTree(); }
  else if (row.classList.contains("file")) openFile(row.dataset.path);
}
$("tree").addEventListener("click", (e) => { const row = e.target.closest(".row"); if (row) activateRow(row); });
// Arrow keys move through the list; Right and Left open and close folders (Enter and Space press the row, as for any button).
$("tree").addEventListener("keydown", (e) => {
  const row = e.target.closest(".row");
  if (!row) return;
  const rows = [...$("tree").querySelectorAll(".row")];
  const at = rows.indexOf(row);
  const go = (next) => { if (next && next !== row) { row.tabIndex = -1; next.tabIndex = 0; next.focus(); } };
  const isDir = row.classList.contains("dir"), open = row.getAttribute("aria-expanded") === "true";
  if (e.key === "ArrowDown") go(rows[at + 1]);
  else if (e.key === "ArrowUp") go(rows[at - 1]);
  else if (e.key === "Home") go(rows[0]);
  else if (e.key === "End") go(rows.at(-1));
  else if (e.key === "ArrowRight") { if (isDir && !open) activateRow(row); else if (isDir) go(rows[at + 1]); }
  else if (e.key === "ArrowLeft") {
    if (isDir && open) activateRow(row);
    else { const parent = row.dataset.path.slice(0, row.dataset.path.lastIndexOf("/")); go(rows.find((r) => r.dataset.path === parent)); }
  } else return;
  e.preventDefault();
});

// Clicking a file shows it and offers a copy and a download. While it is open it follows the file.
const IMAGE = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const MAX_TEXT = 512 * 1024;
let viewing = null; // { path, bytes, text, url }
async function openFile(path) {
  const entry = await store.get(path);
  if (!entry || entry.type !== "file") return;
  showFile(path, entry.data);
}
function showFile(path, bytes) {
  const same = viewing?.path === path; // the same file again, changed: stay where the reader is
  const scroll = same ? $("viewer-text").scrollTop : 0;
  if (viewing?.url) URL.revokeObjectURL(viewing.url);
  viewing = { path, bytes, text: null, url: null };
  $("viewer-name").textContent = path.slice(1);
  const [shape, kind] = fileIcon(path.split("/").pop());
  $("viewer-icon").className = `i i-${shape} fi`;
  $("viewer-icon").dataset.kind = kind;
  const type = IMAGE[path.split(".").pop().toLowerCase()];
  if (!type && bytes.byteLength <= MAX_TEXT) { try { viewing.text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* not text */ } }
  const box = $("viewer-text");
  let lineCount = 0;
  if (type) {
    viewing.url = URL.createObjectURL(new Blob([bytes], { type }));
    $("viewer-img").src = viewing.url;
    $("viewer-img").alt = path.slice(1);
  } else if (viewing.text !== null) {
    const lines = viewing.text.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop(); // a final newline does not start another line
    lineCount = lines.length;
    box.style.setProperty("--digits", String(String(lines.length).length));
    const coloured = tokenize(viewing.text, path); // per line: [class, text] pieces; null when the file is shown plain
    box.replaceChildren(...lines.map((line, n) => {
      const el = document.createElement("div");
      el.className = "l";
      const pieces = coloured?.[n];
      if (!pieces?.some(([cls]) => cls)) el.textContent = line;
      else el.append(...pieces.map(([cls, text]) => { if (!cls) return text; const span = document.createElement("span"); span.className = `t-${cls}`; span.textContent = text; return span; }));
      return el;
    }));
  } else {
    box.textContent = `This file can't be shown here (${bytes.byteLength > MAX_TEXT ? "it is too large" : "it is not text"}). Use Download to save it.`;
  }
  $("viewer-size").textContent = `${lineCount ? `${lineCount.toLocaleString("en")} line${lineCount === 1 ? "" : "s"} · ` : ""}${sizeText(bytes.byteLength)}`;
  box.classList.toggle("note", !type && viewing.text === null);
  $("viewer-copy").hidden = viewing.text === null;
  $("viewer-save").hidden = false;
  $("viewer-image").hidden = !type;
  box.hidden = !!type;
  $("viewer").hidden = false;
  $("tree-wrap").hidden = true;
  box.scrollTop = scroll;
}
function showGone() { // the open file was deleted or moved away
  const box = $("viewer-text");
  box.textContent = "This file is no longer there.";
  box.classList.add("note");
  box.hidden = false;
  $("viewer-image").hidden = true;
  $("viewer-copy").hidden = $("viewer-save").hidden = true;
  $("viewer-size").textContent = "";
}
function closeViewer() {
  if (viewing?.url) URL.revokeObjectURL(viewing.url);
  const path = viewing?.path;
  viewing = null;
  $("viewer").hidden = true;
  $("tree-wrap").hidden = false;
  return path;
}
function download(bytes, name, type = "application/octet-stream") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
$("viewer-back").addEventListener("click", () => { // back to the row the file was opened from
  const path = closeViewer();
  const row = [...$("tree").querySelectorAll(".row")].find((r) => r.dataset.path === path) ?? $("tree").querySelector(".row");
  if (row) { for (const r of $("tree").querySelectorAll('.row[tabindex="0"]')) r.tabIndex = -1; row.tabIndex = 0; row.focus(); }
});
$("viewer-copy").addEventListener("click", () => { if (viewing?.text != null) copy(viewing.text); });
$("viewer-save").addEventListener("click", () => { if (viewing) download(viewing.bytes, viewing.path.split("/").pop()); });
$("download-all").addEventListener("click", async () => {
  $("download-all").disabled = true;
  try { download(await machine.archive(), "work.tar.gz", "application/gzip"); }
  catch (err) { console.error(err); note(`Could not make the archive: ${err?.message ?? err}`, { warn: true, ms: 8000 }); }
  finally { $("download-all").disabled = false; }
});
// Uploads: the button, or files dropped on a panel. Returns the names the files got in ~/work.
async function upload(fileList) {
  const names = [];
  for (const file of fileList) {
    let bytes;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { continue; } // a dropped folder cannot be read as a file
    const name = file.name.replace(/[\/\\\0]/g, "_");
    await machine.putFile("/" + name, bytes);
    names.push(name);
  }
  if (names.length) note(`Uploaded ${names.length} file${names.length === 1 ? "" : "s"} to ~/work`);
  else if (fileList.length) note("Folders can't be uploaded. Drop the files inside instead.", { warn: true, ms: 6000 });
  return names;
}
$("upload").addEventListener("click", () => $("upload-input").click());
$("upload-input").addEventListener("change", async () => { await upload($("upload-input").files); $("upload-input").value = ""; });
// A panel that takes dropped files: shows its hint while files are dragged over it, then uploads them.
function dropZone(panel, hint, after = () => {}) {
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
  let depth = 0;
  panel.addEventListener("dragenter", (e) => { if (hasFiles(e)) { depth++; hint.hidden = false; e.preventDefault(); } });
  panel.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  panel.addEventListener("dragleave", () => { if (depth && !--depth) hint.hidden = true; });
  panel.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0; hint.hidden = true;
    if (machine) after(await upload(e.dataTransfer.files));
  });
}
dropZone($("files-pane"), $("drop-hint"));
// Dropped on Pi, the files' paths also go into the prompt, as a terminal does with a dropped file.
dropZone($("agent-pane"), $("agent-drop"), (names) => {
  if (!names.length || !agent) return;
  agentTerm.term.paste(names.map((name) => `${WORK}/${name}`.replace(/[^\w@%+=:,.\/-]/g, "\\$&")).join(" ") + " ");
  agentTerm.term.focus();
});
let leaving = false;
const leave = () => { leaving = true; location.reload(); }; // the page's own reloads: no question asked
let armed = 0;
$("wipe").addEventListener("click", async () => { // takes two presses, to guard against a slip
  if (!armed) {
    setLabel("wipe", "Delete all files?"); // shown in full while armed (style.css)
    $("wipe").classList.add("armed");
    armed = setTimeout(() => { armed = 0; setLabel("wipe", "Clear"); $("wipe").classList.remove("armed"); }, 4000);
    return;
  }
  await store.clear();
  leave();
});

// ---- Terminals: Pi on the left, a shell at the bottom right. Both are open from the start, under the key screen ----
const onLink = (url) => { status.link = url; renderStatusSoon(); };
const agentTerm = createTerminal($("term"), {
  fontSize: 13, scrollback: 10000, onCopy: copy, onLink,
  // A program may name the window after what it is doing, with a mark in front. Pi names it "π - <folder>", and
  // "π - <session> - <folder>" once the session has a name (/name): the session's name is shown above it.
  onTitle(title) {
    document.title = tabTitle(title);
    $("agent-title").textContent = title.replace(/^(?:π\s+-\s+|[^\p{L}\p{N}]+)/u, "").replace(/(?:^|\s+-\s+)work$/, "").trim();
  },
});
const shellTerm = createTerminal($("shell"), { fontSize: 12, onCopy: copy, onLink });
const taps = { agent: null, shell: null };                  // for tests: receive the raw output
const activity = { windowStart: 0, windowBytes: 0, busyAt: 0 }; // when Pi last printed more than a trickle
let machine = null, agent = null, shell = null, restarting = false;

async function launchAgent() {
  $("ended").hidden = true;
  agentTerm.term.reset();
  document.title = tabTitle("");
  $("agent-title").textContent = "";
  setPhase("starting", "Starting Pi");
  $("starting").hidden = false; // until Pi draws something
  let quiet = 0, announced = false, drawn = 0;
  const announce = () => {
    if (announced) return;
    announced = true;
    clearTimeout(quiet);
    $("starting").hidden = true;
    timeline.agentReady ??= performance.now();
    setPhase("ready"); setBoot("Ready", 100, "done");
    renderFacts();
  };
  agent = await machine.spawn("agent", { cols: agentTerm.term.cols, rows: agentTerm.term.rows }, (bytes) => {
    drawn += bytes.length;
    agentTerm.term.write(bytes);
    taps.agent?.(bytes);
    const now = performance.now();
    if (now - activity.windowStart > 2000) { activity.windowStart = now; activity.windowBytes = 0; }
    if ((activity.windowBytes += bytes.length) > 256) activity.busyAt = now;
    // Ready once the first screen has been drawn: a screenful of output, then a pause. (A program may first send a few
    // bytes to ask the terminal what it supports; that alone does not count.)
    if (!announced && drawn >= 400) {
      $("starting").hidden = true;
      clearTimeout(quiet);
      quiet = setTimeout(announce, 350);
    }
  }, () => {
    agent = null; status.paused = false;
    clearTimeout(quiet);
    $("starting").hidden = true;
    if (restarting) return;
    setPhase("ended");
    $("ended").hidden = false;
    if ($("gate").hidden) $("again").focus();
  });
  if (agent?.resumed) announce(); // taken over from the snapshot: it was at its input screen when that was made
}
async function restartAgent() {
  restarting = true;
  if (agent) { const gone = new Promise((r) => { const t = setInterval(() => { if (!agent) { clearInterval(t); r(); } }, 30); }); agent.kill("CONT"); agent.kill(); await gone; }
  restarting = false;
  await launchAgent();
  agentTerm.term.focus();
}
async function launchShell() { // when the shell exits (exit, Ctrl-D), open a new one
  shell = await machine.spawn("shell", { cols: shellTerm.term.cols, rows: shellTerm.term.rows }, (bytes) => { shellTerm.term.write(bytes); taps.shell?.(bytes); }, () => {
    shell = null;
    setTimeout(launchShell, 300);
  });
}
agentTerm.term.onData((data) => agent?.write(data));
agentTerm.term.onResize(({ cols, rows }) => agent?.resize(cols, rows));
shellTerm.term.onData((data) => shell?.write(data));
shellTerm.term.onResize(({ cols, rows }) => shell?.resize(cols, rows));
$("again").addEventListener("click", restartAgent);
$("restart").addEventListener("click", restartAgent);

// While this tab is hidden and Pi is idle, pause it: then it uses no CPU at all.
// Nothing is paused while a request is in flight or output is still coming.
let pauseTimer = 0;
function pauseIfIdle() {
  pauseTimer = 0;
  if (!document.hidden || !agent || status.paused || status.phase !== "ready") return;
  if (status.inflight || performance.now() - activity.busyAt < 15000) { pauseTimer = setTimeout(pauseIfIdle, 5000); return; }
  agent.kill("STOP");
  status.paused = true;
  renderStatusSoon();
}
document.addEventListener("visibilitychange", () => {
  clearTimeout(pauseTimer); pauseTimer = 0;
  if (document.hidden) { if (PAUSE_AFTER > 0) pauseTimer = setTimeout(pauseIfIdle, PAUSE_AFTER); }
  else if (status.paused) { agent?.kill("CONT"); status.paused = false; renderStatusSoon(); }
});

// ---- Light and dark ----
// The page follows the system until it is told otherwise; the choice is kept with the panel sizes and put on the page
// by map.mjs before the first paint. The terminals take their colours along (terminal.mjs), Pi's included.
const dark = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => (document.documentElement.dataset.theme ?? (dark.matches ? "dark" : "light")) === "dark";
function applyTheme() {
  for (const { setDark } of [agentTerm, shellTerm]) setDark(isDark());
  window.__map?.redraw();
}
for (const button of document.querySelectorAll(".theme-toggle")) button.addEventListener("click", () => {
  document.documentElement.dataset.theme = isDark() ? "light" : "dark";
  savedLayout.set({ ...savedLayout.get(), theme: document.documentElement.dataset.theme });
  applyTheme();
});
dark.addEventListener("change", applyTheme);
applyTheme();

// ---- The dividers, and hiding the right column ----
{
  const layout = savedLayout.get();
  const remember = (name) => (value, done) => { if (done) savedLayout.set({ ...savedLayout.get(), [name]: Math.round(value * 10) / 10 }); };
  splitter($("split-x"), $("panes"), { axis: "x", variable: "--side", min: 16, max: 60, initial: 30, onChange: remember("side") }).set(layout.side ?? 30);
  splitter($("split-y"), $("side"), { axis: "y", variable: "--lower", min: 15, max: 85, initial: 50, onChange: remember("lower") }).set(layout.lower ?? 50);
  const showSide = (shown, save) => { // the terminals refit themselves when their size changes
    document.body.classList.toggle("side-hidden", !shown);
    setLabel("side-toggle", shown ? "Hide panel" : "Show panel");
    $("side-toggle").setAttribute("aria-pressed", String(shown));
    if (save) savedLayout.set({ ...savedLayout.get(), sideHidden: !shown });
  };
  showSide(!layout.sideHidden, false);
  $("side-toggle").addEventListener("click", () => { showSide(document.body.classList.contains("side-hidden"), true); agentTerm.term.focus(); });
}

// ---- Start in the background: Linux, then Pi and the shell, while the user deals with the key ----
window.__map?.done(); // the file has been read to its end
setBoot("Unpacking…", 0);
const started = (async () => {
  const early = window.__early?.worker ? window.__early : null; // the worker early.mjs started while the page was loading
  if (early) { early.closed = true; Object.assign(timeline, { earlyStart: early.startedAt, earlySent: early.sentAt || undefined }); }
  const [parts, files] = await Promise.all([unpackParts(), store.open()]);
  for (const id of early?.sent ? ["disk"] : ["kernel", "distro", "disk"]) if (!parts[id]) throw new Error(`this page has no embedded "${id}"`);
  timeline.unpacked = performance.now();
  index.load(files);
  renderTree(); renderStatusSoon();
  setBoot("Starting Linux…", 35);
  setPhase("starting", "Starting Linux");
  const workerSource = INLINE ? null : $("worker-src")?.textContent;
  machine = await startMachine(parts, { files, test: TEST, onBridge, onFiles }, workerSource, INLINE ? null : early);
  timeline.machineReady = performance.now();
  $("st-version").textContent = `Pi ${machine.info.agentVersion} · Linux ${machine.info.kernelVersion}`;
  renderFacts();
  setBoot("Starting Pi…", 60);
  await Promise.all([launchAgent(), launchShell()]);
  timeline.launched = performance.now();
})();
started.catch((err) => {
  console.error(err);
  setBoot(`Could not start: ${err?.message ?? err}`, 100, "failed");
  setPhase("error", "Could not start");
});

// ---- The key screen ----
const message = (text, cls = "") => { $("msg").textContent = text; $("msg").className = cls; };
const verify = (key) => (ASSUME_KEY_OK ? Promise.resolve({ state: "ok", detail: "" }) : verifyKey(key, { api: API, gateway: isGateway(API), online: () => navigator.onLine }));

// The key is settled: save it (if the box is checked) or forget a saved one, remove the key screen and reveal the work screen.
async function begin(key) {
  if ($("remember").checked) savedKey.set(key); else savedKey.clear();
  $("key").value = ""; // do not leave it in the field
  $("key").disabled = $("go").disabled = true;
  $("skip").hidden = true;
  message("Starting…");
  try {
    await started;
    await machine.setKey(key);
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) { $("gate").classList.add("leaving"); await sleep(420); } // goes up, row by row (style.css)
    $("gate").hidden = true;
    $("gate").classList.remove("leaving");
    agentTerm.refit(); shellTerm.refit();
    agentTerm.term.focus();
  } catch (err) {
    message(`Could not start: ${err?.message ?? err}`, "warn");
  }
}
$("key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = cleanKey($("key").value);
  const problem = keyProblem(key);
  if (problem === "empty") return;
  $("skip").hidden = true;
  if (problem) { // the browser would refuse to send it; say so instead of reporting a failed connection
    $("key").select();
    return message("The key contains characters that can't be used. Copy and paste it again.", "warn");
  }
  $("key").disabled = $("go").disabled = true;
  message("Checking key…");
  const { state, detail } = await verify(key);
  if (state === "ok") return begin(key);
  $("key").disabled = $("go").disabled = false;
  $("key").select();
  if (state === "invalid") return message("This key was rejected. Check it and try again.", "warn");
  // No response: show the reason as is, and leave a way to continue without the check
  message(`No response from ${apiHost(API)} (${detail}). Check your network and try again.`, "warn");
  $("skip").hidden = false;
});
$("skip").addEventListener("click", () => { const key = cleanKey($("key").value); if (!keyProblem(key)) begin(key); });
$("key-show").addEventListener("click", () => {
  const show = $("key").type === "password";
  $("key").type = show ? "text" : "password";
  $("key-show").textContent = show ? "Hide" : "Show";
  $("key-show").setAttribute("aria-pressed", String(show));
});
// A saved key is only put in the field; starting always takes a press of Start.
// If the box is unchecked when Start is pressed, the saved key is discarded (in begin()).
if (savedKey.get()) {
  $("key").value = savedKey.get();
  $("remember").checked = true;
  message("Saved key loaded. Press Start.");
  $("go").focus();
} else $("key").focus();

// Closing or reloading the tab ends the session: the conversation is not kept, and a file still being saved would be
// lost. Have the browser ask first when there is something to lose (not for the page's own reloads).
window.addEventListener("beforeunload", (e) => {
  if (leaving || !(status.requests || status.inflight || status.save === "saving")) return;
  e.preventDefault();
  e.returnValue = "";
});
renderStatus();
tooltips();
// Good to know: a card under the bar, closed by a press anywhere else or Escape.
{
  const pop = $("help-pop"), button = $("help");
  $("help-select").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌥ Option" : "Shift";
  const show = (open) => { pop.hidden = !open; button.setAttribute("aria-expanded", String(open)); };
  button.addEventListener("click", () => show(pop.hidden));
  document.addEventListener("pointerdown", (e) => { if (!pop.hidden && !pop.contains(e.target) && !button.contains(e.target)) show(false); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !pop.hidden) { show(false); button.focus(); } });
}

// ---- ?selftest=<suite>: automated checks, run by scripts/e2e.mjs ----
if (params.get("selftest")) {
  runSelftest(params.get("selftest"), {
    $, params, sleep, started, begin, verify, status, timeline, bridgeLog, index, store, savedKey, taps, restartAgent,
    terms: { agent: agentTerm.term, shell: shellTerm.term },
    get machine() { return machine; }, get agent() { return agent; }, get shell() { return shell; },
    get viewing() { return viewing; },
    upload, openFile, closeViewer, TEST, api: API,
  });
}
