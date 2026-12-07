// Measures one Claude Code session on the machine the page uses, with the mock API (no key, no network).
//   node --experimental-wasm-jspi bench/session.mjs [label] ['{"ENV":"value"}'] [runs]
// Reports, per run: boot (or resuming the snapshot), time to the input screen, key echo, time to first text and to
// the end of a streamed reply. COLD=1 leaves the snapshot out.
import { boot, median, sleep, startClaude } from "./lib.mjs";

const [label = "baseline", envJson = "{}", runs = "2", testJson = "{}"] = process.argv.slice(2);
const env = JSON.parse(envJson);
const extra = JSON.parse(testJson); // more machine test options, e.g. {"batchMs":50}
const results = [];
let started = "";
for (let run = 0; run < Number(runs); run++) {
  const { machine, calls, done, bootMs } = await boot({ test: { env, ...extra } });
  const c = await startClaude(machine);
  started = machine.info.start;
  const m = { bootMs };
  m.toInput = (await c.until(/auto\s*mode\s*on/, 120000)) + 0;                 // spawn -> input screen
  await sleep(2500);                                                            // let startup work settle
  const echo = [];
  for (const ch of "qwxyz") { const from = c.text.length; const t = performance.now(); c.type(ch); const d = await c.until(new RegExp(ch), 5000, from); echo.push(d); await sleep(300); }
  m.keyEchoMs = median(echo);
  let lastId = 0; // the mock numbers each reply with the length of the conversation, so later replies have larger numbers
  for (const round of [1, 2]) {
    const n = calls.length; const nd = done.length; const from = c.text.length;
    c.type(round === 1 ? " say pong" : "say pong again"); await sleep(300);
    const sent = performance.now(); c.type("\r");
    // Wait for a marker of a reply newer than the previous round's (the screen also redraws older replies).
    const newer = async (re, ms) => {
      while (performance.now() - sent < ms && !c.ended) {
        const ids = [...c.text.slice(from).matchAll(re)].map((x) => Number(x[1])).filter((id) => id > lastId);
        if (ids.length) return { at: performance.now() - sent, id: Math.max(...ids) };
        await sleep(10);
      }
      return { at: NaN, id: lastId };
    };
    while (calls.length === n && performance.now() - sent < 60000) await sleep(5);
    m[`enterToApi${round}`] = calls.length > n ? calls[n].at - sent : NaN;
    m[`enterToText${round}`] = (await newer(/r(\d+)w0/g, 60000)).at;
    const end = await newer(/END-OF-MOCK-(\d+)/g, 120000);                                // the reply itself streams for 7.5 s
    m[`enterToEnd${round}`] = end.at; lastId = end.id;
    await sleep(200);
    m[`streamSecs${round}`] = done.length > nd ? done[nd].ms : NaN;                        // how long the reply actually took to arrive
    m[`lagMs${round}`] = done.length > nd ? sent + end.at - done[nd].at : NaN;              // shown this long after the last byte was passed on
    await sleep(1500);
  }
  m.outputKB = c.bytes / 1024;
  c.proc.kill();
  results.push(m);
  await sleep(300);
}
const keys = Object.keys(results[0]);
const fmt = (k, v) => (k.endsWith("Ms") || /^lagMs/.test(k) ? `${v.toFixed(0)} ms` : k === "outputKB" ? `${v.toFixed(0)} KB` : `${(v / 1000).toFixed(2)} s`);
console.log(`${label}${Object.keys(env).length ? " " + JSON.stringify(env) : ""} (${started})`);
for (const k of keys) console.log(`  ${k.padEnd(13)} ${results.map((r) => fmt(k, r[k]).padStart(9)).join(" ")}   median ${fmt(k, median(results.map((r) => r[k])))}`);
process.exit(0);
