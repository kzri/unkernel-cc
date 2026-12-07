import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanKey, keyProblem, verifyKey } from "../src/key.mjs";

test("cleanKey strips whitespace and invisible characters from a pasted key", () => {
  const zwsp = String.fromCharCode(0x200b), bom = String.fromCharCode(0xfeff), wj = String.fromCharCode(0x2060);
  assert.equal(cleanKey(`  sk-ant\n-abc${zwsp}${bom}${wj}\t `), "sk-ant-abc");
  assert.equal(cleanKey("sk-ant-api03-ABC_def-123"), "sk-ant-api03-ABC_def-123");
});

test("keyProblem reports keys that cannot go in an HTTP header", () => {
  assert.equal(keyProblem(""), "empty");
  assert.equal(keyProblem("sk-ant-ok"), null);
  assert.equal(keyProblem("sk-ant-" + String.fromCharCode(0x2026)), "characters");      // an ellipsis
  assert.equal(keyProblem(String.fromCharCode(0xff4b, 0xff45, 0xff59)), "characters");  // full-width letters
  assert.equal(keyProblem("has space"), "characters");
});

const api = "https://api.example";
test("verifyKey: 200 is ok and the request carries the key and the browser header", async () => {
  let seen;
  const r = await verifyKey("k1", { api, fetchImpl: async (url, init) => { seen = { url, headers: init.headers }; return { status: 200 }; } });
  assert.deepEqual(r, { state: "ok", detail: "" });
  assert.equal(seen.url, "https://api.example/v1/models?limit=1");
  assert.equal(seen.headers["x-api-key"], "k1");
  assert.equal(seen.headers["anthropic-dangerous-direct-browser-access"], "true");
});

test("verifyKey: a gateway is asked with a bearer token, and nothing meant for Anthropic alone", async () => {
  let seen;
  const r = await verifyKey("k1", { api: "https://gateway.example:4000/anthropic", gateway: true, fetchImpl: async (url, init) => { seen = { url, headers: init.headers }; return { status: 200 }; } });
  assert.deepEqual(r, { state: "ok", detail: "" });
  assert.equal(seen.url, "https://gateway.example:4000/anthropic/v1/models?limit=1");
  assert.deepEqual(seen.headers, { authorization: "Bearer k1", "anthropic-version": "2023-06-01" });
  assert.equal((await verifyKey("k", { api, gateway: true, fetchImpl: async () => ({ status: 401 }) })).state, "invalid");
  assert.equal((await verifyKey("k", { api, gateway: true, fetchImpl: async () => ({ status: 404 }) })).state, "ok", "a gateway without a model list: left to Claude Code");
});

test("verifyKey: 401 is invalid; other statuses are left to Claude Code", async () => {
  assert.equal((await verifyKey("k", { api, fetchImpl: async () => ({ status: 401 }) })).state, "invalid");
  assert.equal((await verifyKey("k", { api, fetchImpl: async () => ({ status: 429 }) })).state, "ok");
  assert.equal((await verifyKey("k", { api, fetchImpl: async () => ({ status: 529 }) })).state, "ok");
});

test("verifyKey: no response is an error with the reason, after one retry", async () => {
  let calls = 0;
  const r = await verifyKey("k", { api, retryDelayMs: 1, online: () => false, fetchImpl: async () => { calls++; throw new TypeError("Failed to fetch"); } });
  assert.equal(calls, 2);
  assert.equal(r.state, "error");
  assert.equal(r.detail, "this browser is offline; TypeError: Failed to fetch");
});

test("verifyKey: a transient failure is retried", async () => {
  let calls = 0;
  const r = await verifyKey("k", { api, retryDelayMs: 1, fetchImpl: async () => { if (++calls === 1) throw new TypeError("reset"); return { status: 200 }; } });
  assert.deepEqual([r.state, calls], ["ok", 2]);
});
