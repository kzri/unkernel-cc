// What a program may ask of its terminal that the page has to do itself: set the clipboard, open a link.
// Pure functions (no DOM), used by terminal.mjs.

// "Set the clipboard" (OSC 52) as a program sends it: "<which>;<base64 of the text>". Returns the text, or null for
// anything else, including the request to read the clipboard ("?"), which is never answered.
const MAX_CLIPBOARD = 1 << 20; // characters of base64
export function clipboardText(data) {
  const cut = data.indexOf(";");
  const payload = cut < 0 ? "" : data.slice(cut + 1);
  if (!payload || payload === "?" || payload.length > MAX_CLIPBOARD) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)));
  } catch {
    return null; // not base64, or not text
  }
}

// The address a link in terminal output may open: web pages only. Returns the normalized URL, or null.
export function linkTarget(uri) {
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// The window title a program set, cleaned for use as the tab's title: one line, no control characters, not too long.
export function tabTitle(title, app = "unkernel-cc") {
  const clean = String(title ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 80);
  return clean && clean !== app ? `${clean} · ${app}` : app;
}
