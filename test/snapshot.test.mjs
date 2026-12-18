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

test("the terminal prelude keeps the screen as it was last drawn, without the questions", () => {
  const E = "\x1b";
  const screen = [`${E}[?2026h${E}[2J${E}[1;1Hhello ${E}[38;5;2mworld${E}[0m`, `${E}[c${E}]11;?\x07${E}]4;15;?\x07${E}[?u${E}[?25l${E}[?2026l`].map((s) => enc.encode(s));
  const prelude = dec.decode(terminalPrelude([], screen));
  assert.equal(prelude, `${E}[?2026h${E}[2J${E}[1;1Hhello ${E}[38;5;2mworld${E}[0m${E}[?25l${E}[?2026l`);
  assert.ok(!prelude.includes(DEVICE_ATTRIBUTES_QUERY));
});

test("of what was written before that, the terminal prelude keeps what it set: modes as they were last, the last title", () => {
  const E = "\x1b";
  const before = [`${E}[?1049h${E}[?7l${E}[?1000h${E}[?1002h${E}[>7u${E}[?u${E}]7501;?${E}\\${E}[c`, `${E}]0;first\x07${E}[2J${E}[1;1Ha reply that is ${E}[1mgone${E}[0m${E}[?25h`, `${E}[?2004;1004h${E}]0;\u03c0 - work\x07${E}[?25l${E}[?1002l`].map((s) => enc.encode(s));
  const prelude = dec.decode(terminalPrelude(before, [enc.encode(`${E}[2J`)]));
  assert.equal(prelude, `${E}[?1049h${E}[?7l${E}[?1000h${E}[>7u${E}[?2004h${E}[?1004h${E}]0;\u03c0 - work\x07${E}[?25l${E}[?1002l${E}[2J`);
});

test("the terminal prelude passes the bytes of the screen through unchanged", () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i).filter((b) => b !== 0x1b);
  assert.deepEqual(terminalPrelude([], [all.subarray(0, 100), all.subarray(100)]), all);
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

test("the built snapshot is resumed: Pi is there at once and takes input", { skip: !built && "run npm run disk first" }, async () => {
  const sent = [];
  const mock = mockApi({ deltas: 4, intervalMs: 10 });
  const machine = await createMachine(await parts(), { test: { fetchImpl: (url, init) => { sent.push(JSON.parse(dec.decode(init.body))); return mock(url, init); } } });
  assert.deepEqual([machine.info.start, machine.info.note], ["restored", ""]);
  let text = "";
  const started = performance.now();
  let ended = false;
  const agent = await machine.spawn("agent", { cols: 100, rows: 30 }, (b) => { text += plain(dec.decode(b)); }, () => { ended = true; });
  assert.equal(agent.resumed, true, "the running Pi was taken over");
  assert.ok(/\/\s*commands/.test(text), "the saved screen is played into the terminal at once");
  assert.ok(!/Rehearsal|mock-tool/.test(text), "without the reply that was rehearsed before the machine was saved");
  assert.ok(performance.now() - started < 3000, "no cold start");
  const from = text.length;
  agent.write("zq");
  assert.ok(await eventually(() => /zq/.test(text.slice(from))), "typed keys are echoed by the resumed Pi");
  assert.equal(await machine.exec("pwd"), "/home/user/work");
  assert.equal(await machine.exec("id -un", { user: "root" }), "root");
  assert.equal(await machine.exec("cat /proc/sys/kernel/randomize_va_space"), "0", "the snapshot carries the kernel settings made at boot");
  // The reply that was rehearsed before the machine was saved has left nothing behind: no session to come back to,
  // nothing for the up arrow to bring back, and a first request that carries the first prompt only.
  assert.equal(await machine.exec("ls ~/.pi/agent/sessions 2>/dev/null | wc -l"), "0");
  agent.write("\x7f\x7f"); await new Promise((r) => setTimeout(r, 300));
  const before = text.length;
  agent.write("\x1b[A"); await new Promise((r) => setTimeout(r, 800));
  assert.ok(!/mock-tool|quick\s*brown/.test(text.slice(before)), `the up arrow brings nothing back: ${JSON.stringify(text.slice(before))}`);
  machine.setKey("test-key");
  agent.write("say pong\r");
  assert.ok(await eventually(() => sent.length > 0, 15000), "a prompt is sent");
  assert.deepEqual(sent[0].messages.filter((m) => m.role !== "system").map((m) => [m.role, m.content[0].text]), [["user", "say pong"]], "the conversation starts with it");
  assert.ok(await eventually(() => /END-OF-MOCK-\d/.test(text), 15000), "and the reply is shown");
  // The page's extension for Pi is loaded: the indicator beside "Working" is its slow one, not Pi's own (in Braille)
  assert.equal(await machine.exec("ls ~/.pi/agent/extensions"), "unkernel-cc.js");
  assert.ok(/[\u00b7\u2022\u25cf]\s*Working/.test(text.slice(before)) && !/[\u2800-\u28ff]/.test(text.slice(before)), `the working indicator: ${JSON.stringify(text.slice(before).match(/.\s*Working/g)?.slice(0, 6))}`);
  assert.equal(await machine.exec("test -e /tmp/zero || echo gone; grep MemFree /proc/meminfo | awk '{ print ($2 > 1700000) }'"), "gone\n1", "the file of zeros that emptied the free memory is gone, and the memory is free");
  // Node's cache of compiled code is there for the next start (Pi was started and left once before the one that was saved).
  assert.ok(Number(await machine.exec("du -sk /tmp/node-compile-cache | cut -f1")) > 1000, "the compile cache is in the saved machine");
  // The snapshot holds one Pi. Once that has exited, the next one is started.
  agent.kill();
  assert.ok(await eventually(() => ended), "it exits when asked");
  const next = await machine.spawn("agent", { cols: 100, rows: 30 }, () => {}, () => {});
  assert.equal(next.resumed, false);
  next.kill();
});

// The saved machine is taken once Pi has answered a prompt (the rehearsal in src/vm.mjs), with the code for a
// request loaded. So the first prompt of a resumed session is sent as soon as the later ones.
test("a resumed Pi sends prompt after prompt, the first without a wait", { skip: !built && "run npm run disk first" }, async () => {
  const mock = mockApi({ deltas: 4, intervalMs: 10 });
  const sent = []; // when each request was made
  const fetchImpl = async (url, init) => { sent.push(performance.now()); return mock(url, init); };
  const machine = await createMachine(await parts(), { test: { fetchImpl } });
  machine.setKey("test-key");
  assert.equal(machine.info.start, "restored");
  const agent = await machine.spawn("agent", { cols: 120, rows: 40 }, () => {}, () => {});
  await new Promise((r) => setTimeout(r, 1500));
  for (const round of [1, 2, 3]) {
    const before = sent.length;
    for (const ch of `say pong ${round}`) { agent.write(ch); await new Promise((r) => setTimeout(r, 20)); }
    await new Promise((r) => setTimeout(r, 500));
    const entered = performance.now();
    agent.write("\r");
    assert.ok(await eventually(() => sent.length > before, 15000), `prompt ${round} is sent`);
    if (round === 1) assert.ok(sent[before] - entered < 1000, `the first prompt is sent at once (${((sent[before] - entered) / 1000).toFixed(1)} s)`);
    await new Promise((r) => setTimeout(r, 3000)); // the reply ends
  }
  agent.kill();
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
  const agent = await machine.spawn("agent", { cols: 100, rows: 30 }, () => {}, () => {});
  assert.equal(agent.resumed, true);
  agent.kill();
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
