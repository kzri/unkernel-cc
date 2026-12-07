// Boots the real machine (src/vm.mjs on unkernel under Node) and checks what the page relies on.
// Run with: node --experimental-wasm-jspi --test
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { BRIDGE_URL } from "../src/bridge.mjs";
import { createMachine, WORK } from "../src/vm.mjs";
import { eventually, sleep, testParts } from "./support.mjs";

const dec = new TextDecoder();
let machine;
const batches = [];   // every onFiles(puts, dels) call
const bridge = [];    // every bridge log entry
const requests = [];  // what the fake API received
const fakeApi = async (url, init) => {
  requests.push({ url, method: init.method, headers: Object.fromEntries(init.headers), body: init.body ? dec.decode(init.body) : "" });
  return new Response(JSON.stringify({ data: [{ id: "model-1" }] }), { status: 200, headers: { "content-type": "application/json" } });
};
// The paths reported since `from`, as { puts: Map(path -> entry), dels: Set(path) }, later batches winning.
const changesSince = (from) => {
  const puts = new Map(), dels = new Set();
  for (const [p, d] of batches.slice(from)) {
    for (const path of d) { dels.add(path); for (const k of [...puts.keys()]) if (k === path || k.startsWith(path + "/")) puts.delete(k); }
    for (const [path, entry] of p) { puts.set(path, entry); dels.delete(path); }
  }
  return { puts, dels };
};

before(async () => {
  const initial = [
    ["/kept", { type: "dir", mode: 0o755 }],
    ["/kept/run.sh", { type: "file", mode: 0o755, data: new TextEncoder().encode("#!/bin/sh\necho ran\n") }],
    ["/kept/link", { type: "symlink", target: "run.sh" }],
  ];
  const parts = await testParts();
  // The kernel and the Alpine image gzipped, as the page hands them over (the snapshot tests pass them unpacked).
  machine = await createMachine({ ...parts, kernel: new Uint8Array(gzipSync(parts.kernel)), distro: new Uint8Array(gzipSync(parts.distro)) }, {
    files: initial,
    onFiles: (puts, dels) => batches.push([puts, dels]),
    onBridge: (e) => bridge.push(e),
    test: { fetchImpl: fakeApi },
  });
  machine.setKey("the-real-key");
});
after(() => { setTimeout(() => process.exit(0), 100).unref(); }); // the kernel keeps the process alive otherwise

test("the machine reports its versions", () => {
  assert.match(machine.info.kernelVersion, /^\d+\.\d+/);
  assert.equal(machine.info.claudeVersion, "0.0.0-test");
});

test("commands run in the work folder, as the unprivileged user", async () => {
  assert.equal(await machine.exec("pwd; id -un"), `${WORK}\nuser`);
});

test("files given at start are in the work folder, with their modes and links", async () => {
  assert.equal(await machine.exec("./kept/run.sh; readlink kept/link; ./kept/link; stat -c %a kept/run.sh"), "ran\nrun.sh\nran\n755");
});

test("the guest has no network, only loopback", async () => {
  assert.equal(await machine.exec("ip -o addr | awk '{print $2}' | sort -u | tr '\\n' ' '"), "lo");
});

// unkernel finds the code it has translated by address, so the machine turns address-space randomisation off:
// with it, the stack, the heap and the libraries of a program move on every start.
test("a program gets the same addresses every time it starts", async () => {
  const layout = "/bin/busybox cat /proc/self/maps";
  const first = await machine.exec(layout);
  assert.match(first, /\[stack\]/);
  assert.equal(await machine.exec(layout), first);
});

test("changes made in the guest are reported: create, write, mode, link", async () => {
  const from = batches.length;
  await machine.exec("mkdir -p a/b && printf hello > a/b/f.txt && chmod 600 a/b/f.txt && ln -s a/b/f.txt l");
  const { puts } = await eventually(() => { const c = changesSince(from); return c.puts.has("/l") && c.puts.has("/a/b/f.txt") && c; });
  assert.equal(puts.get("/a").type, "dir");
  assert.equal(puts.get("/a/b").type, "dir");
  assert.equal(dec.decode(puts.get("/a/b/f.txt").data), "hello");
  assert.equal(puts.get("/a/b/f.txt").mode & 0o777, 0o600);
  assert.deepEqual({ type: puts.get("/l").type, target: puts.get("/l").target }, { type: "symlink", target: "a/b/f.txt" });
});

test("a rename is reported as the old path gone and everything under the new one written", async () => {
  const from = batches.length;
  await machine.exec("mv a moved");
  const { puts, dels } = await eventually(() => { const c = changesSince(from); return c.dels.has("/a") && c.puts.has("/moved/b/f.txt") && c; });
  assert.ok(dels.has("/a"));
  assert.equal(dec.decode(puts.get("/moved/b/f.txt").data), "hello");
  assert.equal(puts.get("/moved/b").type, "dir");
});

test("a delete is reported", async () => {
  const from = batches.length;
  await machine.exec("rm -r moved l");
  const { dels } = await eventually(() => { const c = changesSince(from); return c.dels.has("/moved") && c.dels.has("/l") && c; });
  assert.ok(!changesSince(from).puts.size || [...changesSince(from).puts.keys()].every((p) => !p.startsWith("/moved")));
  assert.ok(dels.has("/moved"));
});

test("putFile uploads a file the guest can read, and reports it with the folders it created", async () => {
  const from = batches.length;
  machine.putFile("/up/load/data.bin", new Uint8Array([1, 2, 3, 4, 5]));
  const { puts } = await eventually(() => { const c = changesSince(from); return c.puts.has("/up/load/data.bin") && c; });
  assert.equal(puts.get("/up").type, "dir");
  assert.equal(puts.get("/up/load").type, "dir");
  assert.deepEqual([...puts.get("/up/load/data.bin").data], [1, 2, 3, 4, 5]);
  assert.equal(await eventually(async () => (await machine.exec("od -An -tu1 up/load/data.bin 2>/dev/null")).replace(/\s+/g, " ").trim()), "1 2 3 4 5");
});

test("archive returns the work folder as a .tar.gz", async () => {
  const archive = await machine.archive();
  assert.deepEqual([archive[0], archive[1]], [0x1f, 0x8b]);
  const tar = gunzipSync(archive).toString("latin1");
  for (const name of ["./kept/run.sh", "./up/load/data.bin"]) assert.ok(tar.includes(name), name);
});

test("an HTTP request in the guest reaches the API through the bridge, with the host's key", async () => {
  const before = requests.length;
  const out = await machine.exec(`wget -q -O- --header 'x-api-key: guest-placeholder' --header 'anthropic-version: 2023-06-01' ${BRIDGE_URL}/v1/models?limit=1`);
  assert.equal(out, '{"data":[{"id":"model-1"}]}');
  const sent = requests[before];
  assert.equal(sent.url, "https://api.anthropic.com/v1/models?limit=1");
  assert.equal(sent.headers["x-api-key"], "the-real-key");           // the guest never had this
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  assert.deepEqual(bridge.slice(-3).map((e) => [e.phase, e.status]), [["request", undefined], ["response", 200], ["done", 200]]);
});

test("a POST body from the guest arrives intact", async () => {
  const before = requests.length;
  const body = JSON.stringify({ model: "m", max_tokens: 8, messages: [{ role: "user", content: "x".repeat(20000) }] });
  await machine.exec(`cat > /tmp/body.json <<'END'\n${body}\nEND\nwget -q -O- --header 'content-type: application/json' --post-file /tmp/body.json ${BRIDGE_URL}/v1/messages`);
  assert.equal(requests[before].method, "POST");
  assert.equal(requests[before].body.trim(), body);
});

test("a shell on a terminal takes input and can be paused, resumed and ended", async () => {
  let text = "", ended = false;
  const shell = await machine.spawn("shell", { cols: 80, rows: 24 }, (bytes) => { text += dec.decode(bytes); }, () => { ended = true; });
  shell.write("echo sum-$((40+2))\n");
  await eventually(() => /sum-42/.test(text));
  shell.write("pwd\n");
  await eventually(() => text.includes(WORK));

  shell.write("while :; do echo tick; sleep 0.1; done\n");
  await eventually(() => (text.match(/tick/g) ?? []).length > 3);
  shell.kill("STOP");                                   // what the page does while its tab is hidden
  await sleep(300);
  const paused = text.length;
  await sleep(700);
  assert.equal(text.length, paused, "no output while stopped");
  shell.kill("CONT");
  await eventually(() => text.length > paused);
  shell.kill();
  await eventually(() => ended);
});

test("the disk is unpacked only where it is read", async () => {
  const { disk } = machine.stats();
  assert.ok(disk.chunks >= 1 && disk.chunksInflated >= 1 && disk.chunksInflated <= disk.chunks, JSON.stringify(disk));
});
