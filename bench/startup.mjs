// Where does the time go between spawning Claude Code and its input screen? Looks at disk reads and at the terminal path.
//   node --experimental-wasm-jspi bench/startup.mjs ['{"workOnDisk":true}']
import { boot, median, sleep, startClaude } from "./lib.mjs";

const extra = JSON.parse(process.argv[2] ?? "{}");
const { machine, bootMs } = await boot({ test: { cold: true, ...extra } }); // a boot, not the snapshot: this is about starting Claude Code
const snap = () => { const d = machine.stats().disk; return { reads: d.reads, chunks: d.chunksInflated, MB: +(d.bytesInflated / 1048576).toFixed(1), waits: d.waits, of: d.chunks }; };
console.log(`boot ${bootMs.toFixed(0)} ms; disk so far`, snap());

// The terminal path on its own: how long a key takes to come back from a program that does no work (cat echoes through the tty).
const sh = { text: "" };
const shell = await machine.spawn("shell", { cols: 100, rows: 30 }, (b) => { sh.text += new TextDecoder().decode(b); }, () => {});
await sleep(600);
shell.write("stty -icanon min 1; cat\r"); await sleep(600);
const echo = [];
for (const ch of "abcdefgh") { const from = sh.text.length; const t = performance.now(); shell.write(ch); while (!sh.text.slice(from).includes(ch) && performance.now() - t < 2000) await sleep(1); echo.push(performance.now() - t); await sleep(120); }
console.log(`tty echo through cat: median ${median(echo).toFixed(1)} ms (${echo.map((x) => x.toFixed(0)).join(" ")})`);
shell.kill();

for (const label of ["first start", "second start (guest file cache warm)"]) {
  const before = snap();
  const c = await startClaude(machine);
  const toInput = await c.until(/auto\s*mode\s*on/, 120000);
  const after = snap();
  console.log(`${label}: to input ${(toInput / 1000).toFixed(2)} s; inflated ${after.chunks - before.chunks} chunks (${(after.MB - before.MB).toFixed(1)} MB), ${after.waits - before.waits} reads had to wait`);
  await sleep(1500);
  c.proc.kill(); await sleep(500);
}
console.log("disk total", snap());
process.exit(0);
