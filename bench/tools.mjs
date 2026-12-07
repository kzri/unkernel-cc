// What does it cost Claude Code to run a command? Its Bash tool starts a bash for every command, and most commands
// start more programs. Measured on the machine the page resumes (COLD=1: a boot), with the mock API.
//   node --experimental-wasm-jspi bench/tools.mjs     ROUNDS=6: six rounds of the five commands (five by default)
//   ASLR=1: with address-space randomisation in the guest, as it was before
//   ENV='{"BUN_JSC_useJIT":"0"}': more environment variables for Claude Code, to compare a setting (boots: a saved
//   machine cannot be resumed with another environment)
import { mockApi } from "../src/bridge.mjs";
import { boot, median, sleep, startClaude } from "./lib.mjs";

const commands = ["git --version", "ls -la", "git status", "cat notes.txt", "seq 1 400"];
const rounds = Number(process.env.ROUNDS ?? 5);
const mock = mockApi({ deltas: 20, intervalMs: 10 });
const main = []; // when each request of Claude Code's main loop (the one that carries the tools) was made
const fetchImpl = (url, init) => {
  try { if (JSON.parse(new TextDecoder().decode(init.body)).tools?.length) main.push(performance.now()); } catch { /* no body */ }
  return mock(url, init);
};
const { machine, calls, done } = await boot({ test: { fetchImpl, env: JSON.parse(process.env.ENV ?? "{}") } });
if (process.env.ASLR) await machine.exec("echo 2 > /proc/sys/kernel/randomize_va_space", { user: "root" });
const aslr = await machine.exec("cat /proc/sys/kernel/randomize_va_space");
console.log(`machine ${machine.info.start}, address-space randomisation ${aslr === "0" ? "off" : `on (${aslr})`}`);

console.log("\nStarting a program in the guest (ms per start; three runs)");
const loops = [
  ["git --version", 50, "git --version >/dev/null"],
  ["bash -c true", 30, "bash -c true"],
  ["bash -lc 'ls /usr/bin | wc -l'", 30, "bash -lc 'ls /usr/bin | wc -l' >/dev/null"],
  ["git status", 20, "git status >/dev/null 2>&1"],
];
for (const [label, n, command] of loops) {
  const runs = [];
  for (let run = 0; run < 3; run++) { const t = performance.now(); await machine.exec(`for i in $(seq ${n}); do ${command}; done`); runs.push((performance.now() - t) / n); }
  console.log(`  ${label.padEnd(32)} ${runs.map((ms) => ms.toFixed(1).padStart(6)).join(" ")}`);
}

// The mock cannot answer the safety check of Claude Code's auto mode, so these commands are allowed up front.
// (Claude Code reads its settings again when the file changes. A command that reads outside the work folder is
// checked all the same.)
await machine.exec("seq 1 40 > notes.txt");
const settings = { permissions: { allow: commands.map((c) => `Bash(${c})`) } };
await machine.exec(`mkdir -p ~/.claude && cat > ~/.claude/settings.json <<'JSON'\n${JSON.stringify(settings)}\nJSON`);
const c = await startClaude(machine);
await c.until(/auto\s*mode\s*on/, 120000); await sleep(2500);
const settled = async () => { for (let n = -1; n !== done.length || calls.length > done.length;) { n = done.length; await sleep(1200); } };
// Type a prompt (key by key: a burst is taken for a paste, and Enter then does not send it) and wait for `requests`
// requests of the main loop. Returns when they were made.
const turn = async (prompt, requests) => {
  const before = main.length;
  for (const ch of prompt) { c.type(ch); await sleep(15); }
  await sleep(600);
  const sent = performance.now(); c.type("\r");
  while (main.length - before < requests && performance.now() - sent < 60000 && !c.ended) await sleep(10);
  if (main.length - before < requests) { console.log(`no answer to "${prompt}"; the screen ends with: ${JSON.stringify(c.text.slice(-300).replace(/\s+/g, " "))}`); process.exit(1); }
  await settled();
  return main.slice(before, before + requests);
};
await turn("say pong", 1); // the first prompt of a session does work of its own
console.log(`\nClaude Code runs a command with its Bash tool (ms from the request that is answered with the command to the one that carries its result; ${rounds} runs)`);
const times = commands.map(() => []);
const started = performance.now();
for (let round = 0; round < rounds; round++) {
  for (const [i, command] of commands.entries()) { const [asked, answered] = await turn(`mock-tool: ${command}`, 2); times[i].push(answered - asked); }
}
for (const [i, command] of commands.entries()) console.log(`  ${command.padEnd(32)} ${times[i].map((ms) => ms.toFixed(0).padStart(6)).join(" ")}`);
const all = times.flat();
console.log(`  ${"median, first run of each left out".padEnd(32)} ${median(times.flatMap((t) => t.slice(1))).toFixed(0).padStart(6)}`);
console.log(`  ${"average and longest of all".padEnd(32)} ${(all.reduce((a, b) => a + b, 0) / all.length).toFixed(0).padStart(6)} ${Math.max(...all).toFixed(0).padStart(6)}`);
console.log(`  all ${all.length} turns with their prompts and replies: ${((performance.now() - started) / 1000).toFixed(0)} s`);
process.exit(0);
