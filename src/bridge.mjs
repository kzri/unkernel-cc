// Forwards the HTTP requests of a program inside the guest to fetch() on the host (the page).
// A guest without a network can then use any API the page can reach.
//
//  host:   createKernel({ commands: { "api-bridge": apiBridge({ getKey }) } })
//  guest:  nc -lk -s 127.0.0.1 -p 8080 -e /run/kw/bin/api-bridge      (the host function is called once per connection)
//            (Pi is told so in its settings: the "baseUrl" of its provider is "http://127.0.0.1:8080")
//
// The API key is added on the host. The guest only needs a placeholder; the real key never enters it.
// upstream is api.anthropic.com or, with gateway: true, a gateway that speaks the same API (src/api.mjs).
// What runs in the guest is not trusted: it may be following instructions from a file it was given. So only the
// calls of ALLOWED leave, only to upstream, and always with the host's key or none; anything else gets a 403.
import { ANTHROPIC, browserHeaders, keyHeaders } from "./api.mjs";

// Not passed on from the guest: what belongs to its own connection, and its word that it is a browser calling
// Anthropic (Pi says so on every call; the host says it where it is true).
const DROP_REQUEST = ["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "keep-alive", "expect", "user-agent", "origin", "referer", "anthropic-dangerous-direct-browser-access"];
const REASON = { 200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 413: "Payload Too Large", 429: "Too Many Requests", 500: "Internal Server Error", 529: "Overloaded" };
const DROP_RESPONSE = ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"];
const ALLOWED = ["POST /v1/messages", "POST /v1/messages/count_tokens", "GET /v1/models"]; // what an agent needs; the key opens more than that (files, batches, ...)
const UNHELD = 4; // the pieces of a response that are passed on at once whatever batchMs says

// The address a request of the guest goes to, or null when it is not one of ALLOWED. The path is the guest's own
// text, so it is judged by where the whole address leads once it is parsed: joined to a host, ".example.com/x" would
// make another host of it, and "/v1/messages/../files" another call.
export function targetOf(upstream, method, path) {
  if (!path?.startsWith("/")) return null;
  let url, base;
  try { url = new URL(upstream + path); base = new URL(upstream); } catch { return null; }
  if (url.origin !== base.origin || url.username || url.password) return null;
  const prefix = base.pathname.replace(/\/+$/, "");
  return ALLOWED.some((call) => `${method} ${url.pathname}` === call.replace(" ", ` ${prefix}`)) ? url.href : null;
}

export function apiBridge({ upstream = ANTHROPIC, gateway = false, getKey = () => "", log = () => {}, fetchImpl = (...a) => fetch(...a), batchMs = 0 } = {}) {
  return async (c) => {
    const reader = c.stdin.getReader();
    const writer = c.stdout.getWriter();
    const enc = new TextEncoder();
    let buf = new Uint8Array(0);
    const more = async () => {
      const { done, value } = await reader.read();
      if (done) return false;
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf); next.set(value, buf.length);
      buf = next;
      return true;
    };
    const take = async (n) => { // take the first n bytes (reading more if needed)
      while (buf.length < n) if (!(await more())) break;
      const part = buf.subarray(0, n);
      buf = buf.subarray(part.length);
      return part;
    };
    const line = async () => { // one line, up to CRLF
      for (;;) {
        const i = buf.indexOf(10);
        if (i >= 0) return new TextDecoder().decode(await take(i + 1)).replace(/\r?\n$/, "");
        if (!(await more())) return null;
      }
    };
    const reply = async (status, text) => {
      await writer.write(enc.encode(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${text}\n`));
      await writer.close();
    };

    const requestLine = await line();
    if (!requestLine) return; // closed without sending anything
    const [method, path] = requestLine.split(" ");
    const headers = new Headers();
    for (let l; (l = await line()); ) {
      const i = l.indexOf(":");
      if (i > 0) headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim());
    }
    let body;
    if (headers.has("content-length")) body = await take(Number(headers.get("content-length")));
    else if (/chunked/i.test(headers.get("transfer-encoding") ?? "")) {
      const parts = [];
      for (;;) {
        const size = parseInt((await line()) ?? "0", 16);
        if (!size) break;
        parts.push((await take(size)).slice());
        await line();
      }
      body = new Uint8Array(await new Blob(parts).arrayBuffer());
    }

    const target = targetOf(upstream, method, path);
    if (!target) {
      log({ phase: "request", method, path });
      log({ phase: "error", method, path, error: "not a call this page forwards", ms: 0 });
      return reply("403 Forbidden", "bridge: this page forwards only calls to /v1/messages and /v1/models");
    }

    // Replace the credentials with the host's API key; what the guest sent is dropped in any case (with a key of
    // its own, a program could send the work folder to somebody else's account).
    const key = getKey();
    headers.delete("authorization");
    headers.delete("x-api-key");
    if (key) for (const [name, value] of Object.entries(keyHeaders(key, gateway))) headers.set(name, value);
    for (const name of DROP_REQUEST) headers.delete(name);
    for (const [name, value] of Object.entries(browserHeaders(gateway))) headers.set(name, value); // to Anthropic: declares a direct call from a browser

    const started = Date.now();
    log({ phase: "request", method, path }); // every call is reported as it goes: request, then response and done, or error
    let res;
    try {
      res = await fetchImpl(target, { method, headers, redirect: "error", /* a redirect would take the key along */ body: body?.length ? body : undefined, signal: c.signal });
    } catch (err) {
      log({ phase: "error", method, path, error: String(err?.message ?? err), ms: Date.now() - started });
      return reply("502 Bad Gateway", `bridge: ${err?.message ?? err}`);
    }
    log({ phase: "response", method, path, status: res.status, ms: Date.now() - started }); // the response has started
    let head = `HTTP/1.1 ${res.status} ${res.statusText || REASON[res.status] || "Status"}\r\n`; // HTTP/2 responses carry no reason phrase
    for (const [name, value] of res.headers) if (!DROP_RESPONSE.includes(name)) head += `${name}: ${value}\r\n`;
    await writer.write(enc.encode(head + "connection: close\r\n\r\n"));
    if (res.body) {
      // Pass on what arrives as it arrives, but not more often than every batchMs (a number, or a function that
      // gives it for this response): what arrives sooner than that after the last piece waits and goes along with
      // the next. The bytes and their order are untouched. (A streamed reply comes in dozens of pieces a second,
      // and an agent that draws its screen for each of them draws it less often this way.) The first pieces of a
      // response are never held back: a reply begins with its head, and the first of its text follows closely.
      const every = typeof batchMs === "function" ? batchMs() : batchMs;
      const from = res.body.getReader();
      let held = [], passedAt = -Infinity, passes = 0, timer = 0, writing = Promise.resolve(), failed = null;
      const pass = () => {
        clearTimeout(timer); timer = 0;
        if (!held.length) return;
        const bytes = held.length === 1 ? held[0] : new Uint8Array(held.reduce((n, piece) => n + piece.length, 0));
        if (held.length > 1) { let at = 0; for (const piece of held) { bytes.set(piece, at); at += piece.length; } }
        held = []; passedAt = performance.now(); passes++;
        writing = writing.then(() => writer.write(bytes)).catch((err) => { failed ??= err; });
      };
      for (;;) {
        const { done, value } = await from.read();
        if (failed) { from.cancel().catch(() => {}); throw failed; } // the program has closed the connection
        if (done) break;
        held.push(value);
        const wait = every - (performance.now() - passedAt);
        if (wait <= 0 || passes < UNHELD) pass(); else timer ||= setTimeout(pass, wait);
      }
      pass();
      await writing;
      if (failed) throw failed;
    }
    log({ phase: "done", method, path, status: res.status, ms: Date.now() - started }); // all of it has been passed on
    await writer.close();
  };
}

// The command that starts listening in the guest (BusyBox nc, part of the base Alpine image)
export const BRIDGE_LISTEN = ["nc", ["-lk", "-s", "127.0.0.1", "-p", "8080", "-e", "/run/kw/bin/api-bridge"]];
export const BRIDGE_URL = "http://127.0.0.1:8080";

// A mock API for tests and measurements: returns a streaming response of the real shape at a fixed pace (no key, no
// network). A request of the agent's own loop (one that offers tools) gets a long response: deltas chunks,
// intervalMs apart, a paragraph every twelve, or what words(i) gives for each. Any other request gets a short one.
export function mockApi({ deltas = 300, intervalMs = 25, words = null } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const enc = new TextEncoder();
  const ev = (o) => enc.encode(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  let replies = 0;
  return async (url, init) => {
    let body = {};
    try { body = JSON.parse(new TextDecoder().decode(init.body)); } catch { /* no body */ }
    if (new URL(url).pathname.endsWith("/count_tokens")) return json({ input_tokens: 10 });
    // Every reply is a message of its own, as with the real API (an agent may join replies that share an id).
    const base = { id: `msg_mock${++replies}`, type: "message", role: "assistant", model: body.model ?? "mock" };
    const usage = { input_tokens: 10, output_tokens: 1 };
    if (!body.stream) return json({ ...base, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage });
    const main = (body.tools?.length ?? 0) > 0;
    const n = main ? deltas : 3;
    const id = body.messages?.length ?? 0; // the reply carries the length of the conversation, so a test can tell replies apart on screen (1, 3, 5, ...)
    // A prompt of the form "mock-tool: <command>" is answered with a request to run that command with the bash tool,
    // so that tests can exercise the tool loop. The follow-up request (carrying the tool's result) gets a text reply.
    const last = body.messages?.findLast((m) => m.role === "user");
    const lastText = typeof last?.content === "string" ? last.content : (last?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const command = main && body.tools?.some((t) => t.name === "bash") ? /mock-tool: ([^\n]+)/.exec(lastText)?.[1] : null;
    const stream = new ReadableStream({
      async start(c) {
        c.enqueue(ev({ type: "message_start", message: { ...base, content: [], stop_reason: null, stop_sequence: null, usage } }));
        if (command) {
          c.enqueue(ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_mock${replies}`, name: "bash", input: {} } }));
          c.enqueue(ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } }));
          c.enqueue(ev({ type: "content_block_stop", index: 0 }));
          c.enqueue(ev({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }));
          c.enqueue(ev({ type: "message_stop" }));
          return c.close();
        }
        c.enqueue(ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        for (let i = 0; i < n; i++) {
          await sleep(intervalMs);
          c.enqueue(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: words && main ? words(i) : `r${id}w${i} ${i % 12 === 11 ? "\n\n" : ""}` } }));
        }
        c.enqueue(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `\n\nEND-OF-MOCK-${id}` } }));
        c.enqueue(ev({ type: "content_block_stop", index: 0 }));
        c.enqueue(ev({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: n } }));
        c.enqueue(ev({ type: "message_stop" }));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}
