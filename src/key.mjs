// The API key: cleaning up what was pasted, and checking it against the API.
import { browserHeaders, keyHeaders } from "./api.mjs";

// Strip whitespace, line breaks and invisible format characters (zero-width space, BOM, ...) that come along with a paste.
export const cleanKey = (raw) => raw.replace(/[\s\p{Cf}]/gu, "");

// Why a key cannot be used as typed, or null. Anything outside printable ASCII cannot go in an HTTP header:
// the browser refuses before sending, which would otherwise look like a network failure.
export const keyProblem = (key) => (!key ? "empty" : /[^\x21-\x7e]/.test(key) ? "characters" : null);

// Ask the API for one entry of the model list to see whether the key is accepted.
// Returns { state: "ok" | "invalid" | "error", detail }. "error" means there was no response at all; detail says why.
// Anything but 401 (overload, limits, a gateway without a model list, ...) counts as ok and is left for Pi
// to report. gateway: the address is a gateway, which takes the key as a bearer token (src/api.mjs).
export async function verifyKey(key, { api, gateway = false, fetchImpl = (...a) => fetch(...a), retries = 1, retryDelayMs = 1000, online = () => true } = {}) {
  let detail = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, retryDelayMs)); // the failure may have been transient
    try {
      const res = await fetchImpl(`${api}/v1/models?limit=1`, {
        redirect: "error", // the key goes to this address and to no other
        headers: { ...keyHeaders(key, gateway), "anthropic-version": "2023-06-01", ...browserHeaders(gateway) },
      });
      return { state: res.status === 401 ? "invalid" : "ok", detail: "" };
    } catch (err) {
      detail = `${online() ? "" : "this browser is offline; "}${err?.name ?? "Error"}: ${err?.message ?? err}`;
    }
  }
  return { state: "error", detail };
}
