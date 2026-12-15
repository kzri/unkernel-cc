// How much host CPU does the machine use when nothing is happening? (Matters for battery and fan noise.)
//   node --experimental-wasm-jspi bench/idle.mjs          the machine the page resumes (COLD=1: a boot, with two more baselines)
import { boot, READY, sleep, startAgent } from "./lib.mjs";

const cpu = async (label, ms = 20000) => {
  const before = process.cpuUsage(); const t = performance.now();
  await sleep(ms);
  const used = process.cpuUsage(before); const wall = performance.now() - t;
  console.log(`${label.padEnd(46)} ${(((used.user + used.system) / 1000) / wall * 100).toFixed(1)}% of one core`);
};
const { machine } = await boot({ test: { env: JSON.parse(process.env.ENV ?? "{}") } }); // ENV='{"UNKERNEL_CC_REFRESH":"0"}': another setting (boots)
console.log(`machine ${machine.info.start}`);
if (machine.info.start === "booted") { // nothing runs yet: two baselines
  await sleep(1500);
  await cpu("Linux booted, no program running", 8000);
  await machine.spawn("shell", { cols: 100, rows: 30 }, () => {}, () => {});
  await sleep(1000);
  await cpu("idle shell", 8000);
}
const c = await startAgent(machine);
await c.until(READY, 120000); await c.warmedUp(); await sleep(3000);
await cpu("Freehand idle at its input screen");
c.type("say pong"); await sleep(300); c.type("\r"); await sleep(14000); // the reply ends after 9 s
await cpu("Freehand idle after a reply");
c.type("say pong again"); await sleep(300); c.type("\r"); await sleep(1500); // the mock's reply takes 7.5 s to arrive
await cpu("Freehand while a reply streams", 5000);
await sleep(6000);
c.proc.kill("STOP");                      // what the page does while its tab is hidden and Freehand is idle
await sleep(500);
await cpu("Freehand paused (SIGSTOP)", 8000);
c.proc.kill("CONT");
await sleep(500);
const from = c.text.length; c.type("z");
console.log(`resumed (SIGCONT): a key is echoed after ${(await c.until(/z/, 5000, from)).toFixed(0)} ms`);
process.exit(0);
