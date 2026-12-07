// Where API calls go and how the key is sent there (src/api.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTHROPIC, apiBase, apiHost, apiTexts, browserHeaders, fillTexts, isGateway, isUnencrypted, keyHeaders } from "../src/api.mjs";
import { API } from "../src/vm.mjs";

test("nothing given at build time means api.anthropic.com", () => {
  for (const nothing of [undefined, null, "", "   "]) assert.equal(apiBase(nothing), ANTHROPIC);
  assert.equal(API, ANTHROPIC, "and so it is under Node, where nothing is built in");
  assert.equal(isGateway(apiBase("")), false);
  assert.equal(isGateway(apiBase("https://api.anthropic.com/")), false, "the same address spelled out is not a gateway");
});

test("a gateway's address is cleaned: no slash at the end, a path prefix kept", () => {
  assert.equal(apiBase("https://litellm.example:4000"), "https://litellm.example:4000");
  assert.equal(apiBase(" https://litellm.example:4000/ "), "https://litellm.example:4000");
  assert.equal(apiBase("http://0.0.0.0:4000/anthropic/"), "http://0.0.0.0:4000/anthropic");
  assert.equal(apiBase("HTTPS://Gateway.Example/a/b//"), "https://gateway.example/a/b");
  assert.equal(isGateway(apiBase("https://litellm.example:4000")), true);
  assert.equal(apiHost("https://litellm.example:4000/anthropic"), "litellm.example:4000");
});

test("an address that cannot be used stops the build with the reason", () => {
  assert.throws(() => apiBase("litellm.example:4000"), /https:\/\/ or http:\/\//);
  assert.throws(() => apiBase("not an address"), /not an address/);
  assert.throws(() => apiBase("ftp://gateway.example"), /https:\/\/ or http:\/\//);
  assert.throws(() => apiBase("https://user:secret@gateway.example"), /user name or password/);
  assert.throws(() => apiBase("https://gateway.example/?key=abc"), /query/);
  assert.throws(() => apiBase("https://gateway.example/#x"), /fragment/);
});

test("the key goes to Anthropic in its own header, to a gateway as a bearer token", () => {
  assert.deepEqual(keyHeaders("k", false), { "x-api-key": "k" });
  assert.deepEqual(keyHeaders("k", true), { authorization: "Bearer k" });
  assert.deepEqual(browserHeaders(false), { "anthropic-dangerous-direct-browser-access": "true" });
  assert.deepEqual(browserHeaders(true), {});
});

test("plain HTTP counts as unencrypted, except to this computer", () => {
  assert.equal(isUnencrypted("http://litellm.internal:4000"), true);
  assert.equal(isUnencrypted("http://10.0.0.5:4000"), true);
  assert.equal(isUnencrypted("https://litellm.internal"), false);
  for (const here of ["http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000", "http://gw.localhost:4000"]) assert.equal(isUnencrypted(here), false, here);
});

test("the page's words name where the key goes", () => {
  const direct = apiTexts(ANTHROPIC);
  assert.equal(direct["api-host"], "api.anthropic.com");
  assert.equal(direct["key-label"], "Anthropic API key");
  assert.equal(direct["key-hint"], "The key stays in this page and is sent only to api.anthropic.com.");
  assert.equal(direct["gateway-chip"], "");
  const gateway = apiTexts("https://litellm.example:4000/anthropic");
  assert.equal(gateway["key-label"], "API key");
  assert.equal(gateway["key-sub"], "Start a session with your key for litellm.example:4000.");
  assert.equal(gateway["key-hint"], "The key stays in this page and is sent only to litellm.example:4000.");
  assert.match(gateway["gateway-chip"], /class="chip gateway".*<span>litellm\.example:4000<\/span>/);
  assert.match(apiTexts("http://litellm.internal:4000")["key-hint"], /sent only to litellm\.internal:4000\. That connection is not encrypted\.$/);
});

test("the marks in the page are filled in, and an unknown one stops the build", () => {
  assert.equal(fillTexts('<label>{{key-label}}</label> to {{api-host}}{{gateway-chip}}', ANTHROPIC), "<label>Anthropic API key</label> to api.anthropic.com");
  assert.equal(fillTexts("to {{api-host}}", "https://gw.example"), "to gw.example");
  assert.throws(() => fillTexts("{{no-such-mark}}", ANTHROPIC), /does not know: \{\{no-such-mark\}\}/);
  assert.equal(fillTexts("the {{...}} marks, and {{ spaced }}", ANTHROPIC), "the {{...}} marks, and {{ spaced }}", "only marks made of a name are touched");
});
