// A stand-in for a gateway such as LiteLLM, for trying a page built with API_URL=... and for the tests
// (scripts/e2e.mjs gateway). It takes the key as a bearer token, answers a browser's cross-origin questions the way
// such a proxy does, and replies with the page's own mock API. It keeps a list of what it was sent (never the key).
//   node scripts/fake-gateway.mjs [port]     prints the address to build with and the key to enter
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mockApi } from "../src/bridge.mjs";

export async function startGateway({ key = "sk-test-gateway", prefix = "/gw", port = 0 } = {}) {
  const seen = []; // one entry per request that was not a preflight
  const mock = mockApi({ deltas: 8, intervalMs: 10 });
  const server = createServer(async (req, res) => {
    const cors = { "access-control-allow-origin": "*" };
    const json = (status, body) => { res.writeHead(status, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === "OPTIONS") { // a preflight: every header that is asked for is allowed, by name ("*" would not cover Authorization)
        res.writeHead(200, { ...cors, "access-control-allow-methods": "GET, POST, HEAD, OPTIONS", "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "", "access-control-max-age": "600" });
        return res.end();
      }
      const url = new URL(req.url, "http://gateway.invalid");
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return json(404, { error: { message: `not under ${prefix}` } });
      const path = url.pathname.slice(prefix.length) || "/";
      if (path === "/_seen") return json(200, seen); // for the tests: what has arrived so far
      const authorization = req.headers.authorization ?? "";
      const entry = {
        method: req.method, path: path + url.search, origin: req.headers.origin ?? null,
        authorization: authorization.split(" ")[0] || null,   // the scheme only
        accepted: authorization === `Bearer ${key}`,
        xApiKey: "x-api-key" in req.headers,                   // Anthropic's own header for a key: a gateway should not get it
        browserHeader: "anthropic-dangerous-direct-browser-access" in req.headers, // for a call straight from a browser to Anthropic: a gateway should not get it
        version: req.headers["anthropic-version"] ?? null,
      };
      seen.push(entry);
      if (!entry.accepted) return json(401, { error: { message: "Authentication Error, Invalid proxy server token passed", type: "auth_error", code: "401" } });
      if (path === "/v1/models") return json(200, { object: "list", data: [{ id: "claude-opus-5-5", object: "model", owned_by: "anthropic" }] });
      if (req.method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens")) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const reply = await mock(`http://gateway.invalid${path}`, { body: new Uint8Array(Buffer.concat(chunks)) });
        res.writeHead(reply.status, { ...cors, "content-type": reply.headers.get("content-type") });
        for await (const chunk of reply.body) res.write(chunk);
        return res.end();
      }
      json(404, { error: { message: `no such endpoint: ${path}` } });
    } catch (err) {
      if (!res.headersSent) json(500, { error: { message: String(err?.message ?? err) } }); else res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}${prefix}`, key, seen,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const gateway = await startGateway({ port: Number(process.argv[2]) || 4000 });
  console.log(`A stand-in gateway is listening. Build a page for it with:\n  API_URL=${gateway.url} npm run build\nand enter this key on its key screen: ${gateway.key}`);
}
