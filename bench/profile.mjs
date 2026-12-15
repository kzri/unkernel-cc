// Where does Freehand's time go? Runs a session with the launcher's profiler on (UNKERNEL_CC_PROFILE, see
// scripts/freehand-launch.py), which notes every 10 ms where each thread is, and prints the functions seen most.
// Always a boot: the saved machine holds a Freehand that is not being measured. The launcher is taken from
// scripts/freehand-launch.py as it is now, so a change to it can be tried without `npm run disk`.
//   node --experimental-wasm-jspi bench/profile.mjs [replies] [commands] [idle seconds]     (default 2 4 0)
//   ENV='{"UNKERNEL_CC_REDRAW":"0"}': more environment variables for Freehand;  TOP=30: how many functions to list
import { readFileSync } from "node:fs";
import { boot, READY, root, sleep, startAgent } from "./lib.mjs";

const [replies = "2", commands = "4", idle = "0"] = process.argv.slice(2);
const PROFILE = "/tmp/freehand.prof";
const SAMPLE = process.env.SAMPLE !== "0"; // SAMPLE=0: only the CPU time of each thread, without the profiler (which takes time itself)
const { machine, calls, done } = await boot({ test: { cold: true, env: { ...(SAMPLE ? { UNKERNEL_CC_PROFILE: PROFILE } : {}), ...JSON.parse(process.env.ENV ?? "{}") } } });
await machine.exec(`{ head -1 ~/.local/bin/freehand; cat <<'LAUNCHER'\n${readFileSync(root("scripts/freehand-launch.py"), "utf8")}\nLAUNCHER\n} > /tmp/launcher && cat /tmp/launcher > ~/.local/bin/freehand; seq 1 40 > notes.txt`);
const c = await startAgent(machine);
await c.until(READY, 120000); await c.warmedUp(); await sleep(2000);
// The CPU time of each of Freehand's threads so far, by the thread's name (seconds; the kernel counts in 10 ms).
const threads = async () => {
  const out = await machine.exec('for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = freehand ] && for t in $d/task/*; do echo "$(cat $t/comm) $(cut -d")" -f2- $t/stat | cut -d" " -f13,14)"; done; done');
  const by = {};
  for (const line of out.split("\n")) { const m = /^(.*) (\d+) (\d+)$/.exec(line); if (m) by[m[1]] = (by[m[1]] ?? 0) + (Number(m[2]) + Number(m[3])) / 100; }
  return by;
};
const spent = (before, after) => Object.entries(after).map(([name, v]) => [name, v - (before[name] ?? 0)]).filter(([, v]) => v >= 0.02).sort((a, b) => b[1] - a[1]).map(([name, v]) => `${name} ${v.toFixed(2)}`).join(", ");
// (A thread that has ended is no longer listed, so the whole process is asked for its total, which keeps their time.)
const cpu = async () => { const f = (await machine.exec('for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = freehand ] && cat $d/stat; done')).split(") ").pop().split(" "); return (Number(f[11]) + Number(f[12])) / 100; };
const settled = async () => { for (let n = -1; n !== done.length || calls.length > done.length;) { n = done.length; await sleep(1200); } await c.settled(800); };
const turn = async (label, prompt) => {
  const before = await threads(), all = await cpu(), t = performance.now();
  for (const ch of prompt) { c.type(ch); await sleep(15); }
  await sleep(300); c.type("\r"); await sleep(500);
  await settled();
  const after = await threads();
  console.log(`${label.padEnd(34)} ${((performance.now() - t) / 1000).toFixed(1).padStart(5)} s, ${((await cpu()) - all).toFixed(2)} s of Freehand's CPU; of the threads that are still there: ${spent(before, after)}`);
};
const warmUp = await cpu();
console.log(`start and warm-up: ${warmUp.toFixed(2)} s of Freehand's CPU (not in the profile)`);
for (let i = 0; i < Number(replies); i++) await turn(`a reply of 300 pieces (${i + 1})`, i ? "say pong again" : "say pong");
for (let i = 0; i < Number(commands); i++) await turn(`a command with the bash tool (${i + 1})`, `mock-tool: ${["git --version", "ls -la", "cat notes.txt", "seq 1 400"][i % 4]}`);
if (Number(idle)) { const before = await threads(), all = await cpu(); await sleep(Number(idle) * 1000); const after = await threads(); console.log(`idle for ${idle} s: ${((await cpu()) - all).toFixed(2)} s of Freehand's CPU; of the threads: ${spent(before, after)}`); }
for (const ch of "/exit") { c.type(ch); await sleep(15); }
c.type("\r");
for (let i = 0; i < 100 && !c.ended; i++) await sleep(100);
if (!SAMPLE) process.exit(0);
const counts = JSON.parse(await machine.exec(`cat ${PROFILE}`));
const top = Number(process.env.TOP ?? 14);
// A thread that waits is counted where it waits: those places say nothing about CPU, so they are listed apart.
const WAITS = /threading\.py:\d+ (wait|_wait_for_tstate_lock|join)|selectors\.py:\d+ select|queue\.py:\d+ get|subprocess\.py:\d+ (_try_wait|wait|_wait|communicate)|socket\.py:\d+ readinto|sync\.py:\d+ read|ssl\.py|_animate|follow_output|launch\S* (warm|sample)| sleep$/;
for (const [thread, { samples, own, with: withCalled }] of Object.entries(counts).sort((a, b) => b[1].samples - a[1].samples)) {
  const waiting = Object.entries(own).filter(([key]) => WAITS.test(key)).reduce((n, [, v]) => n + v, 0);
  const busy = samples - waiting;
  console.log(`\n${thread}: ${samples} samples, ${busy} of them not at a place where it waits (${(busy / 100).toFixed(1)} s)`);
  if (busy < 20) continue;
  const list = (title, map, skip) => {
    console.log(`  ${title}`);
    for (const [key, n] of Object.entries(map).filter(([key]) => !skip || !WAITS.test(key)).sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`    ${String(n).padStart(5)} ${(n / busy * 100).toFixed(0).padStart(3)}%  ${key}`);
  };
  list("running itself", own, true);
  list("running, or waiting for what it called", withCalled, false);
}
process.exit(0);
