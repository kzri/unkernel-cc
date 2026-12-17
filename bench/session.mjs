// Measures one Pi session on the machine the page uses, with the mock API (no key, no network).
//   node --experimental-wasm-jspi bench/session.mjs [label] ['{"ENV":"value"}'] [runs]
// Reports, per run: boot (or resuming the snapshot), time to the input screen, key echo (the first key, keys typed
// for the first time, keys typed quickly, twelve Japanese characters at once), Enter to the request, how
// long a streamed reply took to arrive (the mock sends it in 7.5 s; more means Pi read it more slowly), how long the
// screen went on changing after its last byte, and the CPU a reply cost in the guest and on this computer (in the
// 14 s from Enter). COLD=1 leaves the snapshot out.
import { boot, median, READY, sleep, startAgent } from "./lib.mjs";

const [label = "baseline", envJson = "{}", runs = "2", testJson = "{}"] = process.argv.slice(2);
const env = JSON.parse(envJson);
const extra = JSON.parse(testJson); // more machine test options, e.g. {"memoryMiB":1024}
const results = [];
let started = "";
for (let run = 0; run < Number(runs); run++) {
  const { machine, calls, done, bootMs } = await boot({ test: { env, ...extra } });
  const c = await startAgent(machine);
  started = machine.info.start;
  const m = { bootMs };
  m.toInput = (await c.until(READY, 120000)) + 0;                 // spawn -> input screen
  await sleep(2500);                                                            // let startup work settle
  // The CPU used so far: by the guest (everything that is not idle) and by this process, in seconds
  const guestCpu = async () => { const f = (await machine.exec("head -1 /proc/stat")).split(/\s+/).slice(1).map(Number); return (f[0] + f[1] + f[2] + f[5] + f[6]) / 100; };
  const hostCpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };
  { const from = c.text.length; c.type("h"); m.firstKeyMs = await c.until(/h/, 5000, from); await sleep(500); c.type("\x7f"); await sleep(500); } // the first key of the session
  const echo = [];
  for (const ch of "qwxyz") { const from = c.text.length; const t = performance.now(); c.type(ch); const d = await c.until(new RegExp(ch), 5000, from); echo.push(d); await sleep(300); }
  m.keyEchoMs = median(echo);
  // Typed quickly, a key every 70 ms: the longest any of the keys took to appear
  { const from = c.text.length, typed = []; for (const ch of "QWXZJKVBNM") { typed.push([ch, performance.now()]); c.type(ch); await sleep(70); } await sleep(1200); m.burstEchoMs = Math.max(...typed.map(([ch, at]) => c.writtenAt(new RegExp(ch), from) - at)); for (let i = 0; i < 12; i++) c.type("\x7f"); await sleep(800); }
  // Text in a script with many characters, as an input method sends it: twelve at once, none typed before
  { const from = c.text.length; c.type("日本語の入力を試します。"); m.textEchoMs = await c.until(/。/, 5000, from); await sleep(500); for (let i = 0; i < 12; i++) c.type("\x7f"); await sleep(800); }
  for (const round of [1, 2]) {
    const n = calls.length; const nd = done.length;
    c.type(round === 1 ? "say pong" : "say pong again"); await sleep(300);
    const guest = await guestCpu(), host = hostCpu();
    const sent = performance.now(); c.type("\r");
    while (calls.length === n && performance.now() - sent < 60000) await sleep(5);
    m[`enterToApi${round}`] = calls.length > n ? calls[n].at - sent : NaN;
    while (done.length === nd && performance.now() - sent < 120000) await sleep(5);   // the reply itself streams for 7.5 s
    m[`streamSecs${round}`] = done.length > nd ? done[nd].ms : NaN;                    // how long the reply actually took to arrive
    m[`lagMs${round}`] = done.length > nd ? (await c.settled()) - done[nd].at : NaN;  // the screen went on changing this long after the last byte was passed on
    while (performance.now() - sent < 14000) await sleep(20);                        // the same window for every reply
    m[`replyGuestCpuS${round}`] = (await guestCpu()) - guest;
    m[`replyHostCpuS${round}`] = hostCpu() - host;
  }
  // The same key echo with two replies on the screen
  { const full = []; for (const ch of "QWXYZ") { const from = c.text.length; const t = performance.now(); c.type(ch); const d = await c.until(new RegExp(ch), 5000, from); full.push(d); void t; await sleep(300); } m.keyEchoFullMs = median(full); for (let i = 0; i < 6; i++) c.type("\x7f"); await sleep(500); }
  m.outputKB = c.bytes / 1024;
  c.proc.kill();
  results.push(m);
  await sleep(300);
}
const keys = Object.keys(results[0]);
const fmt = (k, v) => (k.endsWith("Ms") || /^lagMs/.test(k) ? `${v.toFixed(0)} ms` : k === "outputKB" ? `${v.toFixed(0)} KB` : /CpuS\d$/.test(k) ? `${v.toFixed(2)} s` : `${(v / 1000).toFixed(2)} s`);
console.log(`${label}${Object.keys(env).length ? " " + JSON.stringify(env) : ""} (${started})`);
for (const k of keys) console.log(`  ${k.padEnd(16)} ${results.map((r) => fmt(k, r[k]).padStart(9)).join(" ")}   median ${fmt(k, median(results.map((r) => r[k])))}`);
process.exit(0);
