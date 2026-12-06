// Opens the built dist/unkernel-cc.html from file:// in a headless Chrome with a temporary profile,
// waits for the page's self-test to finish (the title becomes DONE or ERROR) and prints the result.
//  node scripts/selftest.mjs <query to add to the page URL> [wait in ms] [PNG to save a screenshot to]
//  e.g. node scripts/selftest.mjs selftest=1
// Set CHROME to the Chrome binary, and PROFILE to reuse one profile across runs.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
const [query = "selftest=1", waitMs = "400000", shot = ""] = process.argv.slice(2);
process.stdout.on("error", () => {}); // keep going to the cleanup even if the output is closed early (... | head)
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const url = `${pathToFileURL(root("dist/unkernel-cc.html"))}?${query}`;
const port = String(9400 + Math.floor(Math.random() * 500));
const keepProfile = !!process.env.PROFILE; // a profile given by the caller is kept (for checks that span a reopen)
const profile = process.env.PROFILE ?? root(`build/chrome-profile-${port}`);
const CHROME = process.env.CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const chrome = spawn(CHROME, [
  "--headless=new", "--window-size=1440,820", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
try {
  for (let i = 0; i < 50; i++) {
    try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json(); break; } catch { await sleep(200); }
  }
  if (!target) throw new Error("chrome did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map(); const logs = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) pending.get(m.id)?.(m);
    else if (m.method === "Runtime.consoleAPICalled") logs.push(m.params.type + ": " + m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
    else if (m.method === "Runtime.exceptionThrown") logs.push("EXCEPTION: " + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 400));
    else if (m.method === "Log.entryAdded") logs.push("LOG " + m.params.entry.level + ": " + m.params.entry.text.slice(0, 300));
  };
  const send = (method, params = {}) => new Promise((res) => { pending.set(++id, res); ws.send(JSON.stringify({ id, method, params })); });
  await send("Runtime.enable"); await send("Log.enable");
  const evalJs = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.result?.value;
  const t0 = Date.now(); let title = "";
  while (Date.now() - t0 < Number(waitMs)) { title = await evalJs("document.title"); if (/^(DONE|ERROR)/.test(title ?? "")) break; await sleep(300); }
  console.log("title:", title, `(${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  console.log(await evalJs("document.getElementById('out')?.textContent ?? document.body.innerText.slice(0, 2000)"));
  if (shot) { // save a screenshot
    const { writeFileSync } = await import("node:fs");
    writeFileSync(shot, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  }
  const interesting = logs.filter((l) => !/^log: \[unkernel\]/.test(l));
  if (interesting.length) console.log("--- console ---\n" + interesting.slice(0, 15).join("\n"));
  console.log(`(${logs.length} console lines, ${logs.filter((l) => /^log: \[unkernel\]/.test(l)).length} from the kernel log)`);
} finally {
  chrome.kill();
  if (!keepProfile) setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* if it stays, it is under build/ */ } process.exit(0); }, 800);
}
if (keepProfile) process.exit(0);
