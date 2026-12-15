// Where Freehand's API calls go: api.anthropic.com, or a gateway that speaks the same API (LiteLLM, for one),
// chosen when the page is built:
//   API_URL=https://gateway.example npm run build
// The address is the one under which the gateway serves Anthropic's Messages API (/v1/messages is added to it; for
// LiteLLM its base address, without /v1), and the key entered on the page is sent as a bearer token. Nothing at run time can change the address: a key goes only where the
// key screen says. No DOM here; scripts/build.mjs uses this too.

export const ANTHROPIC = "https://api.anthropic.com";

// The address as given at build time, cleaned: scheme and host, a path prefix if there is one, no slash at the end.
// Nothing given means api.anthropic.com. Throws, with words for whoever runs the build, if it cannot be used.
export function apiBase(given) {
  const text = String(given ?? "").trim();
  if (!text) return ANTHROPIC;
  let url;
  try { url = new URL(text); } catch { throw new Error(`API_URL is not an address: "${text}" (expected something like https://gateway.example:4000)`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`API_URL must start with https:// or http://, not ${url.protocol}//`);
  if (url.username || url.password) throw new Error("API_URL must not carry a user name or password: it is written into the page. The key is entered when the page is used.");
  if (url.search || url.hash) throw new Error("API_URL must not have a query or a fragment: paths such as /v1/messages are added to it");
  return url.origin + url.pathname.replace(/\/+$/, "");
}
export const isGateway = (api) => api !== ANTHROPIC;
export const apiHost = (api) => new URL(api).host;

// Is the key sent there in the clear? (Plain HTTP to this same computer is not counted: nothing leaves it.)
export function isUnencrypted(api) {
  const url = new URL(api);
  return url.protocol === "http:" && !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname) && !url.hostname.endsWith(".localhost");
}

// The header that carries the key: Anthropic's own for an API key, or for a gateway a bearer token (LiteLLM
// takes its keys so). And the header Anthropic wants on a call made straight from a browser.
export const keyHeaders = (key, gateway) => (gateway ? { authorization: `Bearer ${key}` } : { "x-api-key": key });
export const browserHeaders = (gateway) => (gateway ? {} : { "anthropic-dangerous-direct-browser-access": "true" });

// The words of the page that depend on the address, for the {{...}} marks in src/index.html (filled in by the build,
// so that the key screen says where the key goes from its first paint).
const escapeHtml = (s) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
export function apiTexts(api) {
  const gateway = isGateway(api), host = escapeHtml(apiHost(api));
  return {
    "api-host": host,
    "key-label": gateway ? "API key" : "Anthropic API key",
    "key-sub": gateway ? `Start a session with your key for ${host}.` : "Start a session with your Anthropic API key.",
    "key-placeholder": gateway ? "sk-…" : "sk-ant-…",
    "key-hint": `The key stays in this page and is sent only to ${host}.${isUnencrypted(api) ? " That connection is not encrypted." : ""}`,
    "gateway-chip": gateway ? `<span class="chip gateway" data-tip="Freehand's API calls go to this gateway, not to api.anthropic.com."><i class="i i-link"></i><span>${host}</span></span>` : "",
  };
}
export function fillTexts(html, api) {
  const texts = apiTexts(api);
  const out = html.replace(/\{\{([a-z-]+)\}\}/g, (mark, name) => { if (!(name in texts)) throw new Error(`src/index.html has a mark the build does not know: ${mark}`); return texts[name]; });
  return out;
}
