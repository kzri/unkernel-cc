// How much host CPU does the machine use when nothing is happening? (Matters for battery and fan noise.)
//   node --experimental-wasm-jspi bench/idle.mjs          the machine the page resumes (COLD=1: a boot, with two more baselines)
import { boot, sleep, startClaude } from "./lib.mjs";

const cpu = async (label, ms = 20000) => {
  const before = process.cpuUsage(); const t = performance.now();
  await sleep(ms);
  const used = process.cpuUsage(before); const wall = performance.now() - t;
  console.log(`${label.padEnd(46)} ${(((used.user + used.system) / 1000) / wall * 100).toFixed(1)}% of one core`);
};
const { machine } = await boot();
console.log(`machine ${machine.info.start}`);
if (machine.info.start === "booted") { // nothing runs yet: two baselines
  await sleep(1500);
  await cpu("Linux booted, no program running", 8000);
  await machine.spawn("shell", { cols: 100, rows: 30 }, () => {}, () => {});
  await sleep(1000);
  await cpu("idle shell", 8000);
}
const c = await startClaude(machine);
await c.until(/auto\s*mode\s*on/, 120000); await sleep(3000);
await cpu("Claude Code idle at its input screen");
c.type("say pong"); await sleep(300); c.type("\r"); await c.until(/END-OF-MOCK-\d+/, 60000); await sleep(5000);
await cpu("Claude Code idle after a reply");
c.proc.kill("STOP");                      // what the page does while its tab is hidden and Claude Code is idle
await sleep(500);
await cpu("Claude Code paused (SIGSTOP)", 8000);
c.proc.kill("CONT");
await sleep(500);
const from = c.text.length; c.type("z");
console.log(`resumed (SIGCONT): a key is echoed after ${(await c.until(/z/, 5000, from)).toFixed(0)} ms`);
process.exit(0);
