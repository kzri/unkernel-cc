import assert from "node:assert/strict";
import { test } from "node:test";
import { apiBridge, mockApi, targetOf } from "../src/bridge.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();

// A stand-in for what unkernel hands a host command: stdin and stdout streams of one guest connection.
// `pieces` are the chunks the request arrives in.
function connection(pieces) {
  const written = [];
  const c = {
    stdin: new ReadableStream({ start(ctrl) { for (const p of pieces) ctrl.enqueue(typeof p === "string" ? enc.encode(p) : p); ctrl.close(); } }),
    stdout: new WritableStream({ write(chunk) { written.push(chunk.slice()); } }),
    signal: new AbortController().signal,
  };
  return { c, written, text: () => dec.decode(Buffer.concat(written)) };
}
// Split an HTTP response into its parts.
function parse(text) {
  const cut = text.indexOf("\r\n\r\n");
  const [status, ...lines] = text.slice(0, cut).split("\r\n");
  return { status, headers: Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)])), body: text.slice(cut + 4) };
}
const upstream = (handler) => { const seen = []; return { seen, fetchImpl: async (url, init) => { seen.push({ url, method: init.method, headers: Object.fromEntries(init.headers), body: init.body ? dec.decode(init.body) : undefined }); return handler(url, init); } }; };

test("a call is forwarded with the host's key and the response comes back as HTTP/1.1", async () => {
  const up = upstream(() => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json", "request-id": "req_1" } }));
  const log = [];
  const { c, text } = connection(["POST /v1/messages?beta=true HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nAuthorization: Bearer placeholder\r\nUser-Agent: pi\r\nAccept-Encoding: gzip\r\nConnection: keep-alive\r\nX-Custom: 1\r\n\r\n"]);
  await apiBridge({ upstream: "https://api.example", getKey: () => "real-key", log: (e) => log.push(e), fetchImpl: up.fetchImpl })(c);

  const sent = up.seen[0];
  assert.equal(sent.url, "https://api.example/v1/messages?beta=true");
  assert.equal(sent.method, "POST");
  assert.equal(sent.headers["x-api-key"], "real-key");                      // the real key is added here...
  assert.equal(sent.headers.authorization, undefined);                      // ...and the guest's placeholder is dropped
  assert.equal(sent.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(sent.headers["x-custom"], "1");
  for (const hop of ["host", "connection", "accept-encoding", "user-agent"]) assert.equal(sent.headers[hop], undefined, hop);

  const res = parse(text());
  assert.equal(res.status, "HTTP/1.1 200 OK");
  assert.equal(res.headers["content-type"], "application/json");
  assert.equal(res.headers["request-id"], "req_1");
  assert.equal(res.headers.connection, "close");
  assert.equal(res.body, '{"ok":true}');
  assert.deepEqual(log.map((e) => [e.phase, e.method, e.path, e.status]), [["request", "POST", "/v1/messages?beta=true", undefined], ["response", "POST", "/v1/messages?beta=true", 200], ["done", "POST", "/v1/messages?beta=true", 200]]);
});

test("to a gateway the key goes as a bearer token, under the gateway's path, and the bridge adds nothing meant for Anthropic", async () => {
  const up = upstream(() => new Response("{}", { status: 200 }));
  const { c } = connection(["POST /v1/messages?beta=true HTTP/1.1\r\nAuthorization: Bearer placeholder\r\nX-Api-Key: from-guest\r\nAnthropic-Version: 2023-06-01\r\nAnthropic-Beta: a,b\r\nAnthropic-Dangerous-Direct-Browser-Access: true\r\nContent-Length: 2\r\n\r\n{}"]);
  await apiBridge({ upstream: "https://gateway.example:4000/anthropic", gateway: true, getKey: () => "gateway-key", fetchImpl: up.fetchImpl })(c);
  const sent = up.seen[0];
  assert.equal(sent.url, "https://gateway.example:4000/anthropic/v1/messages?beta=true");
  assert.equal(sent.headers.authorization, "Bearer gateway-key");
  assert.equal(sent.headers["x-api-key"], undefined);
  assert.equal(sent.headers["anthropic-dangerous-direct-browser-access"], undefined);
  assert.equal(sent.headers["anthropic-version"], "2023-06-01"); // the program's own headers go along
  assert.equal(sent.headers["anthropic-beta"], "a,b");
});

test("without a host key a call goes out with no credentials, not with the guest's", async () => {
  const up = upstream(() => new Response("", { status: 204 }));
  const { c } = connection(["POST /v1/messages HTTP/1.1\r\nx-api-key: from-guest\r\nauthorization: Bearer from-guest\r\n\r\n"]);
  await apiBridge({ getKey: () => "", fetchImpl: up.fetchImpl })(c);
  assert.equal(up.seen[0].headers["x-api-key"], undefined);
  assert.equal(up.seen[0].headers.authorization, undefined);
});

// The key must not leave for another host, whatever a program in the guest puts in the place of the path.
test("only the calls an agent needs leave the page, and only to the API's own address", async () => {
  const api = "https://api.example", gw = "https://gateway.example:4000/anthropic";
  assert.equal(targetOf(api, "POST", "/v1/messages?beta=true"), `${api}/v1/messages?beta=true`);
  assert.equal(targetOf(api, "POST", "/v1/messages/count_tokens"), `${api}/v1/messages/count_tokens`);
  assert.equal(targetOf(gw, "POST", "/v1/messages"), `${gw}/v1/messages`);
  assert.equal(targetOf(api, "GET", "/v1/models?limit=100"), `${api}/v1/models?limit=100`);
  const refused = [
    ["POST", ".attacker.example/v1/messages"], ["POST", "@attacker.example/v1/messages"], ["POST", ":pw@attacker.example/v1/messages"], ["POST", "1/v1/messages"],
    ["POST", "https://attacker.example/v1/messages"], ["POST", ""], ["POST", undefined], ["POST", "/v1/files"], ["POST", "/v1/messages/../files"],
    ["POST", "/v1/messages/%2e%2e/files"], ["POST", "/v1/messages/batches"], ["POST", "\\\\attacker.example/v1/messages"], ["GET", "/v1/messages"], ["POST", "/v1/models"], ["DELETE", "/v1/files/x"],
  ];
  for (const base of [api, gw]) for (const [method, path] of refused) assert.equal(targetOf(base, method, path), null, `${method} ${path} on ${base}`);
  assert.equal(targetOf(gw, "POST", "/../v1/messages"), null); // above the gateway's own path

  const up = upstream(() => new Response("ok"));
  const log = [];
  const { c, text } = connection(["POST .attacker.example/v1/messages HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}"]);
  await apiBridge({ upstream: api, getKey: () => "real-key", log: (e) => log.push(e.phase), fetchImpl: up.fetchImpl })(c);
  assert.equal(up.seen.length, 0);
  assert.equal(parse(text()).status, "HTTP/1.1 403 Forbidden");
  assert.deepEqual(log, ["request", "error"]);
});

test("a POST body with Content-Length is read across chunk boundaries", async () => {
  const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(5000) }] });
  const request = `POST /v1/messages?beta=true HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${enc.encode(body).length}\r\n\r\n${body}`;
  const pieces = [request.slice(0, 10), request.slice(10, 70), request.slice(70, 3000), request.slice(3000)]; // the request line and headers are split too
  const up = upstream(() => new Response("ok"));
  const { c } = connection(pieces);
  await apiBridge({ fetchImpl: up.fetchImpl })(c);
  assert.equal(up.seen[0].method, "POST");
  assert.equal(up.seen[0].body, body);
  assert.equal(up.seen[0].headers["content-length"], undefined); // fetch sets its own
});

test("a chunked request body is reassembled", async () => {
  const up = upstream(() => new Response("ok"));
  const { c } = connection(["POST /v1/messages HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n", "7\r\n, world\r\n0\r\n\r\n"]);
  await apiBridge({ fetchImpl: up.fetchImpl })(c);
  assert.equal(up.seen[0].body, "hello, world");
});

test("a streamed response is passed on chunk by chunk, in order", async () => {
  const parts = ["event: a\ndata: 1\n\n", "event: b\ndata: 2\n\n", "event: c\ndata: 3\n\n"];
  const up = upstream(() => new Response(new ReadableStream({ async start(ctrl) { for (const p of parts) { ctrl.enqueue(enc.encode(p)); await new Promise((r) => setTimeout(r, 5)); } ctrl.close(); } }), { headers: { "content-type": "text/event-stream" } }));
  const { c, written, text } = connection(["POST /v1/messages HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}"]);
  await apiBridge({ fetchImpl: up.fetchImpl })(c);
  assert.equal(parse(text()).body, parts.join(""));
  assert.ok(written.length >= 1 + parts.length, `expected the head and ${parts.length} separate body writes, got ${written.length}`);
});

// With batchMs, what arrives within that time of the last piece that was passed on goes along with the next one.
test("pieces that arrive close together are passed on together: the same bytes, in fewer writes, the first at once", async () => {
  const parts = Array.from({ length: 30 }, (_, i) => `event: delta\ndata: {"n":${i},"text":"\u65e5\u672c\u8a9e ${i}"}\n\n`);
  let firstSentAt = 0;
  const up = upstream(() => new Response(new ReadableStream({ async start(ctrl) { firstSentAt = performance.now(); for (const p of parts) { ctrl.enqueue(enc.encode(p)); await new Promise((r) => setTimeout(r, 5)); } ctrl.close(); } }), { headers: { "content-type": "text/event-stream" } }));
  const written = [];
  const c = { stdin: new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("POST /v1/messages HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")); ctrl.close(); } }), stdout: new WritableStream({ write(chunk) { written.push([performance.now(), chunk.slice()]); } }), signal: new AbortController().signal };
  await apiBridge({ fetchImpl: up.fetchImpl, batchMs: 60 })(c);
  assert.equal(parse(dec.decode(Buffer.concat(written.map(([, chunk]) => chunk)))).body, parts.join(""));
  const body = written.slice(1); // after the head
  assert.ok(body.length >= 5 && body.length <= 9, `30 pieces over 150 ms, the first four at once and the rest every 60 ms: ${body.length} writes`);
  for (let i = 0; i < 4; i++) { // the head of a reply and the first of its text
    assert.equal(dec.decode(body[i][1]), parts[i]);
    assert.ok(body[i][0] - firstSentAt < 40 + i * 10, `piece ${i} is not held back (${(body[i][0] - firstSentAt).toFixed(0)} ms)`);
  }
  for (let i = 5; i < body.length - 1; i++) assert.ok(body[i][0] - body[i - 1][0] >= 50, `writes ${i - 1} and ${i} are ${(body[i][0] - body[i - 1][0]).toFixed(0)} ms apart`); // (the last write is what was held when the reply ended)
});

test("a piece that is held is passed on when the reply ends, without waiting", async () => {
  const up = upstream(() => new Response(new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("one")); ctrl.enqueue(enc.encode("two")); ctrl.close(); } })));
  const { c, text } = connection(["POST /v1/messages HTTP/1.1\r\n\r\n"]);
  const started = performance.now();
  await apiBridge({ fetchImpl: up.fetchImpl, batchMs: 5000 })(c);
  assert.equal(parse(text()).body, "onetwo");
  assert.ok(performance.now() - started < 1000);
});

test("when the program has closed its connection, the reply is no longer read", async () => {
  let cancelled = false, sent = 0;
  const up = upstream(() => new Response(new ReadableStream({ async pull(ctrl) { await new Promise((r) => setTimeout(r, 5)); if (++sent > 200) ctrl.close(); else ctrl.enqueue(enc.encode("x")); }, cancel() { cancelled = true; } })));
  let writes = 0;
  const c = { stdin: new ReadableStream({ start(ctrl) { ctrl.enqueue(enc.encode("POST /v1/messages HTTP/1.1\r\n\r\n")); ctrl.close(); } }), stdout: new WritableStream({ write() { if (++writes > 2) throw new Error("closed"); } }), signal: new AbortController().signal };
  await assert.rejects(apiBridge({ fetchImpl: up.fetchImpl, batchMs: 20 })(c), /closed/);
  assert.ok(cancelled && sent < 200, `read ${sent} of 200 pieces`);
});

test("an upstream status without a reason phrase still gets one (HTTP/2 has none)", async () => {
  const up = upstream(() => new Response('{"type":"error"}', { status: 401, statusText: "" }));
  const { c, text } = connection(["POST /v1/messages HTTP/1.1\r\n\r\n"]);
  await apiBridge({ fetchImpl: up.fetchImpl })(c);
  assert.equal(parse(text()).status, "HTTP/1.1 401 Unauthorized");
});

test("a failed fetch becomes a 502 the client can read", async () => {
  const log = [];
  const { c, text } = connection(["POST /v1/messages HTTP/1.1\r\n\r\n"]);
  await apiBridge({ log: (e) => log.push(e), fetchImpl: async () => { throw new TypeError("Failed to fetch"); } })(c);
  const res = parse(text());
  assert.equal(res.status, "HTTP/1.1 502 Bad Gateway");
  assert.match(res.body, /Failed to fetch/);
  assert.deepEqual(log.map((e) => e.phase), ["request", "error"]);
  assert.equal(log[1].error, "Failed to fetch");
});

test("a connection closed without a request does nothing", async () => {
  let fetched = false;
  const { c, written } = connection([]);
  await apiBridge({ fetchImpl: async () => { fetched = true; return new Response(""); } })(c);
  assert.equal(fetched, false);
  assert.equal(written.length, 0);
});

const TOOLS = [{ name: "read" }, { name: "bash" }]; // a request of the agent's own loop offers its tools

// An agent may make calls of its own beside its loop (to sum up a conversation, for one): those offer no tools.
test("mockApi: a call that is not the agent's loop gets a short reply, and never a command to run", async () => {
  const api = mockApi({ deltas: 50, intervalMs: 1 });
  const body = { model: "claude-opus-5-5", stream: true, system: "Summarize this conversation.", messages: [{ role: "user", content: "mock-tool: ls" }] };
  const events = (await (await api("https://x/v1/messages", { body: enc.encode(JSON.stringify(body)) })).text()).trim().split("\n\n").map((block) => JSON.parse(block.split("\n")[1].slice(6)));
  assert.equal(events.filter((e) => e.type === "content_block_delta").length, 4); // three words and the end mark
  assert.ok(!events.some((e) => e.content_block?.type === "tool_use"));
});

test("mockApi: a streaming request gets a well-formed event stream, numbered by conversation length", async () => {
  const api = mockApi({ deltas: 4, intervalMs: 1 });
  const res = await api("https://x/v1/messages", { body: enc.encode(JSON.stringify({ model: "claude-opus-5-5", stream: true, tools: TOOLS, messages: [{}, {}, {}] })) });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const events = (await res.text()).trim().split("\n\n").map((block) => JSON.parse(block.split("\n")[1].slice(6)));
  assert.deepEqual(events.map((e) => e.type), ["message_start", "content_block_start", ...Array(5).fill("content_block_delta"), "content_block_stop", "message_delta", "message_stop"]);
  const text = events.filter((e) => e.type === "content_block_delta").map((e) => e.delta.text).join("");
  assert.match(text, /^r3w0 r3w1 r3w2 r3w3 \n\nEND-OF-MOCK-3$/);
});

// Every reply has an id of its own, as with the real API: an agent may join replies that share one.
test("mockApi: a tool call and the reply to its result are messages of their own", async () => {
  const api = mockApi({ deltas: 1, intervalMs: 1 });
  const ask = async (messages) => {
    const res = await api("https://x/v1/messages", { body: enc.encode(JSON.stringify({ model: "claude-opus-5-5", stream: true, tools: TOOLS, messages })) });
    return (await res.text()).trim().split("\n\n").map((block) => JSON.parse(block.split("\n")[1].slice(6)));
  };
  const prompt = { role: "user", content: [{ type: "text", text: "mock-tool: seq 1 3" }] };
  const call = await ask([prompt]);
  const use = call.find((e) => e.type === "content_block_start").content_block;
  assert.deepEqual([use.type, use.name], ["tool_use", "bash"]);
  assert.deepEqual(JSON.parse(call.find((e) => e.type === "content_block_delta").delta.partial_json).command, "seq 1 3");
  assert.equal(call.find((e) => e.type === "message_delta").delta.stop_reason, "tool_use");
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "1\n2\n3" }] };
  const reply = await ask([prompt, { role: "assistant", content: [use] }, result]);
  assert.equal(reply.find((e) => e.type === "content_block_start").content_block.type, "text", "the result is answered with text, not with another call");
  const again = await ask([prompt]);
  const ids = [call, reply, again].map((events) => events[0].message.id);
  assert.equal(new Set(ids).size, 3, `message ids ${ids}`);
  assert.notEqual(again.find((e) => e.type === "content_block_start").content_block.id, use.id, "tool calls have ids of their own too");
});

test("mockApi: non-streaming and token-count requests get JSON", async () => {
  const api = mockApi();
  const message = await (await api("https://x/v1/messages", { body: enc.encode(JSON.stringify({ model: "m", messages: [{}] })) })).json();
  assert.equal(message.content[0].text, "ok");
  assert.equal(message.stop_reason, "end_turn");
  assert.deepEqual(await (await api("https://x/v1/messages/count_tokens", { body: enc.encode("{}") })).json(), { input_tokens: 10 });
});

// The build rehearses a reply before it saves the machine (src/vm.mjs), with text of its own.
test("mockApi: the words of a reply can be given", async () => {
  const api = mockApi({ deltas: 3, intervalMs: 1, words: (i) => ["# A ", "head", "ing"][i] });
  const res = await api("https://x/v1/messages", { body: enc.encode(JSON.stringify({ model: "m", stream: true, tools: TOOLS, messages: [{}] })) });
  const events = (await res.text()).trim().split("\n\n").map((block) => JSON.parse(block.split("\n")[1].slice(6)));
  assert.equal(events.filter((e) => e.type === "content_block_delta").map((e) => e.delta.text).join(""), "# A heading\n\nEND-OF-MOCK-1");
});
