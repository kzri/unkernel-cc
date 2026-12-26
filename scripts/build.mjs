// Writes dist/unkernel-cc.html: a self-contained HTML with Linux and Pi embedded.
//  npm run build          (run npm run disk first, to make build/disk.bin)
//  API_URL=https://gateway.example npm run build     Pi's API calls go to this gateway instead of
//                         api.anthropic.com (src/api.mjs). OUT=<file> writes somewhere else (the tests use it).
//
// Three markers in src/index.html are replaced:
//  <!-- build:csp -->      what the browser is to allow the page (a Content-Security-Policy)
//  <!-- build:style -->    the xterm CSS + the icons (src/icons.mjs) + src/style.css
//  <!-- build:scripts -->  the embedded data as base64 (kernel and Alpine gzipped; the Pi disk and the
//                          snapshot of the started machine, if there is one, are packed already) and
//                          src/worker.mjs, src/early.mjs and src/main.mjs, each bundled into one script.
//                          The order matters: the browser reads the file front to back, and early.mjs starts
//                          resuming the snapshot as soon as it has been read, before the disk (most of the file).
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fetchDistro } from "unkernel/node";
import { apiBase, fillTexts, isGateway, isUnencrypted } from "../src/api.mjs";
import { iconsCss } from "../src/icons.mjs";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const DISK = root("build/disk.bin");
const SNAPSHOT = root("build/snapshot.bin");
const OUT = root(process.env.OUT ?? "dist/unkernel-cc.html");
if (!existsSync(DISK)) throw new Error("build/disk.bin is missing. Run npm run disk first.");
let API;
try { API = apiBase(process.env.API_URL); } catch (err) { console.error(err.message); process.exit(2); }

// ---- Bundle the programs ----
const common = {
  bundle: true, platform: "browser", target: "es2022", minify: true, write: false, logLevel: "warning",
  define: { BUILD_API_URL: JSON.stringify(API) }, // read by src/vm.mjs, on the page and in the worker
};
const bundle = async (entry, extra = {}) =>
  (await build({ ...common, entryPoints: [root(entry)], format: "esm", ...extra })).outputFiles[0].text.replaceAll("</script", "<\\/script");
const pageJs = await bundle("src/main.mjs");
// For the Worker. It is started from a blob: URL, so the URLs the SDK builds relative to its own location cannot be made.
// They are for features not used here (a kernel in a separate file, GL), so a placeholder that parses is enough.
// The format is classic (iife): a page opened from file:// cannot start a module Worker from a blob: URL.
const workerJs = await bundle("src/worker.mjs", { format: "iife", define: { ...common.define, "import.meta.url": JSON.stringify("https://unkernel.invalid/") } });
const earlyJs = await bundle("src/early.mjs", { format: "iife" });

// ---- What the page may do (Content-Security-Policy) ----
// The browser holds the page to this whatever its code does: requests go to the API's address and nowhere else, and
// only the two scripts of this build run (named by their hashes; the worker is started from a blob: URL and is held
// to the same). WebAssembly is needed for the kernel, and inline styles because xterm.js writes its own.
const sha256 = (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const CSP = Object.entries({
  "default-src": "'none'",
  "script-src": `${sha256(earlyJs)} ${sha256(pageJs)} blob: 'wasm-unsafe-eval'`,
  "worker-src": "blob:",
  "connect-src": `${API}/ data:`, // data: is how src/loader.mjs decodes base64 where the browser has no call for it
  "style-src": "'unsafe-inline'",
  "img-src": "data: blob:",
  "base-uri": "'none'",
  "form-action": "'none'",
}).map(([name, value]) => `${name} ${value}`).join("; ");

// ---- Split the template at the markers ----
const template = fillTexts(readFileSync(root("src/index.html"), "utf8"), API); // the words that name where API calls go
const cut = (text, mark) => {
  const m = new RegExp(`<!-- build:${mark}\\b[^>]*-->\\n?`).exec(text);
  if (!m) throw new Error(`src/index.html has no <!-- build:${mark} --> marker`);
  return [text.slice(0, m.index), text.slice(m.index + m[0].length)];
};
const [top, afterCsp] = cut(template, "csp");
const [head, afterStyle] = cut(afterCsp, "style");
const [body, tail] = cut(afterStyle, "scripts");
const css = readFileSync(root("node_modules/@xterm/xterm/css/xterm.css"), "utf8") + "\n" + iconsCss() + readFileSync(root("src/style.css"), "utf8");

// ---- Write it out (in pieces; the embedded data is large) ----
mkdirSync(dirname(OUT), { recursive: true });
const w = createWriteStream(OUT);
const put = (s) => new Promise((done) => w.write(s, done));
const embed = async (id, bytes) => {
  await put(`<script type="application/octet-stream" id="${id}">`);
  await put(bytes.toString("base64"));
  await put(`</script>\n`);
};
await put(`${top}<meta http-equiv="Content-Security-Policy" content="${CSP}">\n${head}<style>\n${css}</style>\n${body}`);
await put(`<script type="text/plain" id="worker-src">${workerJs}</script>\n`);
await embed("kernel", gzipSync(readFileSync(root("node_modules/unkernel/dist/unkernel.wasm")), { level: 9 }));
await embed("distro", gzipSync(readFileSync(await fetchDistro("alpine")), { level: 9 })); // the Alpine image distributed by unkernel (downloaded on first use)
if (existsSync(SNAPSHOT)) await embed("snapshot", readFileSync(SNAPSHOT)); // packed already; the page checks that it belongs to this disk
await put(`<script>${earlyJs}</script>\n`); // runs here, with the disk still to come
await embed("disk", readFileSync(DISK)); // packed in chunks already (src/lazy-disk.mjs)
await put(`<script type="module">${pageJs}</script>\n${tail}`);
await new Promise((done) => w.end(done));
console.log(`${process.env.OUT ?? "dist/unkernel-cc.html"}: ${(statSync(OUT).size / 1e6).toFixed(1)} MB${existsSync(SNAPSHOT) ? "" : " (no snapshot: Pi starts cold)"}${isGateway(API) ? `\nAPI calls go to ${API}${isUnencrypted(API) ? " (not encrypted: the key travels in the clear)" : ""}` : ""}`);
