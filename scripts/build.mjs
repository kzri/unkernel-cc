// Writes dist/unkernel-cc.html: a self-contained HTML with Linux and Pi embedded.
//  npm run build          (run npm run disk first, to make build/disk.bin)
//  API_URL=https://gateway.example npm run build     Pi's API calls go to this gateway instead of
//                         api.anthropic.com (src/api.mjs). OUT=<file> writes somewhere else (the tests use it).
//
// Four markers in src/index.html are replaced:
//  <!-- build:csp -->      what the browser is to allow the page (a Content-Security-Policy)
//  <!-- build:style -->    the typeface + the xterm CSS + the icons (src/icons.mjs) + src/style.css
//  <!-- build:map-labels --> the names of the embedded parts, on the picture of the file (src/map.mjs)
//  <!-- build:scripts -->  the embedded data as base64 (kernel and Alpine gzipped; the Pi disk and the
//                          snapshot of the started machine, if there is one, are packed already) and
//                          src/worker.mjs, src/early.mjs and src/main.mjs, each bundled into one script.
//                          The order matters: the browser reads the file front to back, and early.mjs starts
//                          resuming the snapshot as soon as it has been read, before the disk (most of the file).
import { createHash } from "node:crypto";
import { deflateRawSync, gzipSync } from "node:zlib";
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fetchDistro } from "unkernel/node";
import { apiBase, fillTexts, isGateway, isUnencrypted } from "../src/api.mjs";
import { iconsCss } from "../src/icons.mjs";
import { parseImage } from "../src/lazy-disk.mjs";
import { unpackSnapshot } from "../src/snapshot.mjs";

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
const mapJs = await bundle("src/map.mjs", { format: "iife" });

// ---- The embedded parts, in the order in which they stand in the file ----
const kernel = readFileSync(root("node_modules/unkernel/dist/unkernel.wasm"));
const distro = readFileSync(await fetchDistro("alpine")); // the Alpine image distributed by unkernel (downloaded on first use)
const disk = readFileSync(DISK); // packed in chunks already (src/lazy-disk.mjs)
const snapshot = existsSync(SNAPSHOT) ? readFileSync(SNAPSHOT) : null; // packed already; the page checks that it belongs to this disk
const packed = { kernel: gzipSync(kernel, { level: 9 }), distro: gzipSync(distro, { level: 9 }), snapshot, disk };

// ---- The picture of the file on the key screen (src/map.mjs) ----
// For each part its size in this file and, for a row of stretches of its unpacked content, how dense that is: 0 (can
// be squeezed to a tenth) to 3 (can hardly be squeezed).
const PARTS = [
  ["kernel", "Linux kernel", "compiled to WebAssembly"],
  ["distro", "Alpine Linux", "the system around it"],
  ["snapshot", "A running computer", "saved with Pi already started"],
  ["disk", "Its disk", "Pi, Node.js, git and a shell"],
];
const levels = (ratios) => ratios.map((r) => (r < .12 ? 0 : r < .28 ? 1 : r < .5 ? 2 : 3)).join("");
const density = (bytes, count) => {
  const length = Math.ceil(bytes.length / count);
  return levels(Array.from({ length: count }, (_, i) => { const piece = bytes.subarray(i * length, (i + 1) * length); return piece.length ? deflateRawSync(piece.subarray(0, 32768), { level: 1 }).length / Math.min(piece.length, 32768) : 0; }));
};
const image = parseImage(new Uint8Array(disk));
const mapData = [];
for (const [id, name, about] of PARTS) {
  if (!packed[id]) continue;
  const size = Math.ceil(packed[id].length / 3) * 4; // in base64
  mapData.push({ id, name, about, size, density:
    id === "disk" ? levels(image.chunkSizes.map((length, i) => length / (Math.min(image.chunkBlocks, image.blocks - i * image.chunkBlocks) * image.blockSize)))
    : id === "snapshot" ? density(await unpackSnapshot(new Uint8Array(snapshot)).readState(), 1200)
    : density(id === "kernel" ? kernel : distro, 240) });
}
const mapLabels = mapData.map(({ id, name, about, size }) => `<p data-part="${id}" hidden><b>${name}</b> <span>${(size / 1e6).toFixed(size < 1e7 ? 1 : 0)} MB</span><br>${about}</p>`).join("");

// ---- What the page may do (Content-Security-Policy) ----
// The browser holds the page to this whatever its code does: requests go to the API's address and nowhere else, and
// only the three scripts of this build run (named by their hashes; the worker is started from a blob: URL and is held
// to the same). WebAssembly is needed for the kernel, and inline styles because xterm.js writes its own.
const sha256 = (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const CSP = Object.entries({
  "default-src": "'none'",
  "script-src": `${sha256(mapJs)} ${sha256(earlyJs)} ${sha256(pageJs)} blob: 'wasm-unsafe-eval'`,
  "worker-src": "blob:",
  "connect-src": `${API}/ data:`, // data: is how src/loader.mjs decodes base64 where the browser has no call for it
  "style-src": "'unsafe-inline'",
  "font-src": "data:",
  "img-src": "data: blob:",
  "base-uri": "'none'",
  "form-action": "'none'",
}).map(([name, value]) => `${name} ${value}`).join("; ");

// ---- Split the template at the markers ----
const template = fillTexts(readFileSync(root("src/index.html"), "utf8").replace("<!-- build:map-labels -->", mapLabels), API); // the words that name where API calls go
const cut = (text, mark) => {
  const m = new RegExp(`<!-- build:${mark}\\b[^>]*-->\\n?`).exec(text);
  if (!m) throw new Error(`src/index.html has no <!-- build:${mark} --> marker`);
  return [text.slice(0, m.index), text.slice(m.index + m[0].length)];
};
const [top, afterCsp] = cut(template, "csp");
const [head, afterStyle] = cut(afterCsp, "style");
const [body, tail] = cut(afterStyle, "scripts");
// The typeface of the page (Bricolage Grotesque, SIL Open Font License), whole for Latin text: weight, width and size
const FONT = "node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-standard-normal.woff2";
const fontCss = `@font-face{font-family:"Bricolage Grotesque";font-weight:200 800;font-stretch:75% 100%;src:url(data:font/woff2;base64,${readFileSync(root(FONT)).toString("base64")}) format("woff2")}\n`;
const css = fontCss + readFileSync(root("node_modules/@xterm/xterm/css/xterm.css"), "utf8") + "\n" + iconsCss() + readFileSync(root("src/style.css"), "utf8");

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
await put(`<script type="application/json" id="map-data">${JSON.stringify(mapData.map(({ id, size, density }) => ({ id, size, density })))}</script>\n<script>${mapJs}</script>\n`);
await put(`<script type="text/plain" id="worker-src">${workerJs}</script>\n`);
await embed("kernel", packed.kernel);
await embed("distro", packed.distro);
if (snapshot) await embed("snapshot", snapshot);
await put(`<script>${earlyJs}</script>\n`); // runs here, with the disk still to come
await embed("disk", disk);
await put(`<script type="module">${pageJs}</script>\n${tail}`);
await new Promise((done) => w.end(done));
console.log(`${process.env.OUT ?? "dist/unkernel-cc.html"}: ${(statSync(OUT).size / 1e6).toFixed(1)} MB${snapshot ? "" : " (no snapshot: Pi starts cold)"}${isGateway(API) ? `\nAPI calls go to ${API}${isUnencrypted(API) ? " (not encrypted: the key travels in the clear)" : ""}` : ""}`);
