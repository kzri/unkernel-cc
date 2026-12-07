import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { fetchDistro } from "unkernel";
import { mockApi } from "../src/bridge.mjs";
import { LazyDisk, buildImage, parseImage } from "../src/lazy-disk.mjs";
import { DEVICE_ATTRIBUTES_QUERY, packSnapshot, terminalPrelude, unpackSnapshot } from "../src/snapshot.mjs";
import { createMachine, diskIdentity, prepareSnapshot } from "../src/vm.mjs";

after(() => { setTimeout(() => process.exit(0), 100).unref(); }); // a kernel keeps the process alive otherwise
const enc = new TextEncoder(), dec = new TextDecoder();
const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7) & 255);

test("a container round-trips: header, prelude and state", async () => {
  const state = bytes(100_000), prelude = enc.encode("screen");
  const packed = await packSnapshot({ meta: { buildId: "abc", cols: 120, rows: 40 }, prelude, state, segmentLength: 30_000 });
  const back = unpackSnapshot(packed);
  assert.deepEqual([back.buildId, back.cols, back.rows], ["abc", 120, 40]);
  assert.equal(dec.decode(back.prelude), "screen");
  assert.equal(back.segmentSizes.length, 4); // 100 000 bytes in segments of 30 000
  assert.deepEqual(await back.readState(), state);
});

test("the state is inflated one segment at a time", async () => {
  const state = bytes(64_000, 3);
  const sizes = [];
  const back = unpackSnapshot(await packSnapshot({ meta: {}, prelude: new Uint8Array(0), state, segmentLength: 16_000 }));
  const { gunzipSync } = await import("node:zlib");
  assert.deepEqual(await back.readState({ inflate: async (b) => { const out = new Uint8Array(gunzipSync(b)); sizes.push(out.length); return out; } }), state);
  assert.deepEqual(sizes, [16_000, 16_000, 16_000, 16_000]);
});

test("the build's own deflate is used when given", async () => {
  const state = bytes(50_000, 5);
  const packed = await packSnapshot({ meta: {}, prelude: new Uint8Array(0), state, deflate: async (b) => new Uint8Array(gzipSync(b, { level: 9 })) });
  assert.deepEqual(await unpackSnapshot(packed).readState(), state);
});

test("a damaged container is refused", async () => {
  const packed = await packSnapshot({ meta: {}, prelude: enc.encode("p"), state: bytes(5000) });
  assert.throws(() => unpackSnapshot(packed.subarray(0, packed.length - 10)), /cut short/);
  assert.throws(() => unpackSnapshot(Uint8Array.from([...packed, 0])), /describes/);
  assert.throws(() => unpackSnapshot(enc.encode("UKCCSNP1 an older one")), /bad magic/);
  assert.throws(() => unpackSnapshot(new Uint8Array(4)), /bad magic/);
  const other = unpackSnapshot(await packSnapshot({ meta: {}, prelude: new Uint8Array(0), state: bytes(5000) }));
  await assert.rejects(other.readState({ inflate: async () => new Uint8Array(10) }), /damaged/);
});

test("the terminal prelude keeps the screen and the modes but drops the questions", () => {
  const E = "\x1b";
  const out = [`${E}[?1049h${E}[?2004h${E}[>0q${E}[?u`, `${E}]7501;?\x07${E}[c`, `${E}[2J${E}[1;1Hhello ${E}[38;5;2mworld${E}[0m${E}[?25l`].map((s) => enc.encode(s));
  const prelude = dec.decode(terminalPrelude(out));
  assert.equal(prelude, `${E}[?1049h${E}[?2004h${E}[2J${E}[1;1Hhello ${E}[38;5;2mworld${E}[0m${E}[?25l`);
  assert.ok(!prelude.includes(DEVICE_ATTRIBUTES_QUERY));
});

test("the terminal prelude passes other bytes through unchanged", () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i).filter((b) => b !== 0x1b);
  assert.deepEqual(terminalPrelude([all.subarray(0, 100), all.subarray(100)]), all);
});

test("a lazy disk names its content for snapshots, and a write makes it another generation", async () => {
  const image = parseImage(await buildImage({ size: 16 * 4096, blocks: [[1, bytes(4096)]], meta: { buildId: "b1" } }));
  assert.throws(() => new LazyDisk(image).snapshotState(), /no identity/);
  const disk = new LazyDisk(image, { identity: diskIdentity(image.buildId) });
  assert.deepEqual(disk.snapshotState(), { name: "lazy disk", identity: "unkernel-cc:disk:b1", gen: 1 });
  await disk.write(0, [bytes(4096, 2)]);
  await disk.write(4096, [bytes(4096, 2)]);
  assert.equal(disk.snapshotState().gen, 2);          // however many writes: the content differs from the image
  assert.equal(disk.snapshotSeal().state.gen, 2);
  await disk.write(0, [bytes(4096, 3)]);
  assert.equal(disk.snapshotState().gen, 3);          // written again after a seal
});

// ---- With the real build output (npm run disk), when it is there ----
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const built = existsSync(root("build/disk.bin")) && existsSync(root("build/snapshot.bin"));
const parts = async (change = (s) => s) => ({
  kernel: new Uint8Array(readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"))),
  distro: new Uint8Array(readFileSync(await fetchDistro("alpine"))),
  disk: new Uint8Array(readFileSync(root("build/disk.bin"))),
  snapshot: change(new Uint8Array(readFileSync(root("build/snapshot.bin")))),
});
const plain = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]/g, "");
const eventually = async (probe, ms = 20000) => { for (const t = Date.now(); Date.now() - t < ms; await new Promise((r) => setTimeout(r, 20))) if (probe()) return true; return false; };

test("the built snapshot is resumed: Claude Code is there at once and takes input", { skip: !built && "run npm run disk first" }, async () => {
  const machine = await createMachine(await parts(), { test: { mock: true } });
  assert.deepEqual([machine.info.start, machine.info.note], ["restored", ""]);
  let text = "";
  const started = performance.now();
  let ended = false;
  const claude = await machine.spawn("claude", { cols: 100, rows: 30 }, (b) => { text += plain(dec.decode(b)); }, () => { ended = true; });
  assert.equal(claude.resumed, true, "the running Claude Code was taken over");
  assert.ok(/Claude\s*Code/.test(text), "the saved screen is played into the terminal at once");
  assert.ok(performance.now() - started < 3000, "no cold start");
  const from = text.length;
  claude.write("zq");
  assert.ok(await eventually(() => /zq/.test(text.slice(from))), "typed keys are echoed by the resumed Claude Code");
  assert.equal(await machine.exec("pwd"), "/home/user/work");
  assert.equal(await machine.exec("id -un", { user: "root" }), "root");
  assert.equal(await machine.exec("cat /proc/sys/kernel/randomize_va_space"), "0", "the snapshot carries the kernel settings made at boot");
  // The snapshot holds one Claude Code. Once that has exited, the next one is started.
  claude.kill();
  assert.ok(await eventually(() => ended), "it exits when asked");
  const next = await machine.spawn("claude", { cols: 100, rows: 30 }, () => {}, () => {});
  assert.equal(next.resumed, false);
  next.kill();
});

// Claude Code acts on the date it was first started (kept in its config). In a snapshot that date is the build's:
// an hour later, a dialog meant for long-time users came up after the first reply of every session and held back
// the next prompt. The restore sets the date to now. Here the guest's clock is put three hours ahead first, which
// is what resuming a three-hour-old build looks like to Claude Code.
test("an old build behaves like a new one: prompt after prompt is sent", { skip: !built && "run npm run disk first" }, async () => {
  const mock = mockApi({ deltas: 4, intervalMs: 10 });
  const sent = []; // the requests of the main loop (those that offer tools)
  const fetchImpl = async (url, init) => {
    let body = {};
    try { body = JSON.parse(dec.decode(init.body)); } catch { /* no body */ }
    if (body.tools?.length) sent.push(performance.now());
    return mock(url, init);
  };
  const machine = await createMachine(await parts(), { test: { fetchImpl, clockAhead: 3 * 3600 } });
  machine.setKey("test-key");
  assert.equal(machine.info.start, "restored");
  const [first, now] = (await machine.exec(`grep -o '"firstStartTime": *"[^"]*"' /home/user/.claude.json | cut -d'"' -f4; date -u +%Y-%m-%dT%H:%M:%SZ`)).split("\n");
  assert.ok(Date.parse(now) - Date.now() > 2.9 * 3600_000, `the guest's clock is ahead (${now})`);
  assert.ok(Math.abs(Date.parse(now) - Date.parse(first)) < 60_000, `Claude Code is told it was first started now (${first}, now ${now})`);
  let text = "";
  const claude = await machine.spawn("claude", { cols: 120, rows: 40 }, (b) => { text += plain(dec.decode(b, { stream: true })); }, () => {});
  await new Promise((r) => setTimeout(r, 1500));
  for (const round of [1, 2, 3]) {
    const before = sent.length;
    for (const ch of `say pong ${round}`) { claude.write(ch); await new Promise((r) => setTimeout(r, 20)); } // typed, not pasted
    await new Promise((r) => setTimeout(r, 500));
    claude.write("\r");
    assert.ok(await eventually(() => sent.length > before, 15000), `prompt ${round} is sent`);
    await new Promise((r) => setTimeout(r, 3000)); // the reply ends; a dialog would come up now
  }
  assert.ok(!/Autocompact now defaults|Sends when this closes/.test(text), "no dialog came up");
  claude.kill();
});

test("a snapshot of another disk is not used: the machine boots instead", { skip: !built && "run npm run disk first" }, async () => {
  const machine = await createMachine(await parts((snapshot) => {
    const text = Buffer.from(snapshot.subarray(0, 400)).toString("latin1");
    const at = text.indexOf('"buildId":"') + 11;
    assert.ok(at > 11);
    snapshot[at] = snapshot[at] === 0x30 ? 0x31 : 0x30; // another build id
    return snapshot;
  }));
  assert.equal(machine.info.start, "booted");
  assert.match(machine.info.note, /another disk image/);
  assert.equal(await machine.exec("echo up"), "up");
});

// The page unpacks the snapshot ahead of time, in the worker, while it is still loading the disk (early.mjs).
test("a snapshot unpacked ahead of time is resumed just the same", { skip: !built && "run npm run disk first" }, async () => {
  const all = await parts();
  const ahead = prepareSnapshot(all.snapshot); // not awaited: the machine takes the promise
  const machine = await createMachine({ ...all, snapshot: ahead }, { test: { mock: true } });
  assert.deepEqual([machine.info.start, machine.info.note], ["restored", ""]);
  assert.equal((await ahead).restore.memory.length, 0, "the copy of the guest's memory is let go once the machine has it");
  const claude = await machine.spawn("claude", { cols: 100, rows: 30 }, () => {}, () => {});
  assert.equal(claude.resumed, true);
  claude.kill();
});

test("if unpacking ahead of time failed, the machine boots instead and says why", { skip: !built && "run npm run disk first" }, async () => {
  const all = await parts();
  const failed = prepareSnapshot(all.snapshot.subarray(0, 5000)); // cut short
  failed.catch(() => {});
  const machine = await createMachine({ ...all, snapshot: failed }, { test: { mock: true } });
  assert.equal(machine.info.start, "booted");
  assert.match(machine.info.note, /not used: .*cut short/);
});

test("asked to start cold, the snapshot is left alone", { skip: !built && "run npm run disk first" }, async () => {
  const machine = await createMachine(await parts(), { test: { cold: true } });
  assert.deepEqual([machine.info.start, machine.info.note], ["booted", ""]);
});
