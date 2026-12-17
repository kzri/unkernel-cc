// A saved machine with Pi already started, so that the page can resume it instead of starting Pi
// (about 9 s of emulated CPU, and what its first prompt costs on top). scripts/mkdisk.mjs takes it; vm.mjs restores it.
//
// Container layout (integers little-endian):
//   8 bytes   "UKCCSNP2"
//   u32       length of the header
//   header    JSON: { buildId, cols, rows, preludeLength, stateLength, segmentLength,
//                     segmentSizes: [gzip byte length of each segment], ...meta }
//   prelude   what puts a terminal in the state Pi's was in when the snapshot was taken (see terminalPrelude)
//   segments  gzip streams: the machine as unkernel's encodeSnapshot() made it, cut every segmentLength bytes
//
// Why segments, when one gzip stream would do: inflating 290 MB (a saved machine of that time) in one go left the browser holding about 350 MB more
// for the rest of the session (measured in Chrome 158; the pieces the stream is assembled from are freed but not
// given back). Inflating 16 MB at a time into an array allocated up front does not.
//
// buildId ties the snapshot to the disk image it was taken on: resuming on any other disk would corrupt it.

const MAGIC = "UKCCSNP2";
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
const gzip = (bytes) => pipe(bytes, new CompressionStream("gzip"));
const gunzip = (bytes) => pipe(bytes, new DecompressionStream("gzip"));

// state: the bytes from encodeSnapshot(). deflate: bytes -> gzip bytes (the build passes zlib at level 9).
export async function packSnapshot({ meta, prelude, state, segmentLength = 16 << 20, deflate = gzip }) {
  const segments = [];
  for (let at = 0; at < state.length; at += segmentLength) segments.push(await deflate(state.subarray(at, at + segmentLength)));
  const header = new TextEncoder().encode(JSON.stringify({
    ...meta, preludeLength: prelude.length, stateLength: state.length, segmentLength, segmentSizes: segments.map((s) => s.length),
  }));
  const parts = [header, prelude, ...segments];
  const out = new Uint8Array(12 + parts.reduce((n, p) => n + p.length, 0));
  out.set(new TextEncoder().encode(MAGIC));
  new DataView(out.buffer).setUint32(8, header.length, true);
  let at = 12;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

// Read a container. prelude refers to `bytes`; readState() allocates the state and inflates into it.
export function unpackSnapshot(bytes) {
  if (bytes.length < 12 || new TextDecoder().decode(bytes.subarray(0, 8)) !== MAGIC) throw new Error("not a snapshot of this version (bad magic)");
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  let at = 12;
  const take = (n) => { if (at + n > bytes.length) throw new Error("the snapshot is cut short"); return bytes.subarray(at, (at += n)); };
  const header = JSON.parse(new TextDecoder().decode(take(headerLength)));
  const prelude = take(header.preludeLength);
  const segments = header.segmentSizes.map((n) => take(n));
  if (at !== bytes.length) throw new Error(`the snapshot is ${bytes.length} bytes, its header describes ${at}`);
  return {
    ...header, prelude,
    async readState({ inflate = gunzip } = {}) {
      const state = new Uint8Array(header.stateLength);
      let done = 0;
      for (const packed of segments) {
        const part = await inflate(packed);
        if (done + part.length > state.length) throw new Error("the snapshot is damaged");
        state.set(part, done);
        done += part.length;
      }
      if (done !== state.length) throw new Error("the snapshot is damaged");
      return state;
    },
  };
}

// Questions a program asks its terminal (device attributes, terminal version, keyboard protocol, OSC queries).
const QUERIES = /\x1b\[[>=]?[0-9]*c|\x1b\[>[0-9]*q|\x1b\[\?u|\x1b\][0-9]+(?:;[0-9]+)*;\?(?:\x07|\x1b\\)/g;
// What xterm.js answers to "which terminal are you?" (primary device attributes), for a program that waits for the answer.
export const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";
export const DEVICE_ATTRIBUTES_ANSWER = "\x1b[?1;2c";

// What a program sets in its terminal for as long as it runs: private modes (alternate screen, mouse reports,
// pasting in brackets, ...), keyboard flags, the keypad's mode, and the window's title.
const SETTINGS = /\x1b\[\?([0-9;]+)([hl])|\x1b\[[>=<][0-9;]*u|\x1b[=>]|\x1b\][012];[^\x07\x1b]*(?:\x07|\x1b\\)/g;

// Makes of the recorded terminal output something to play into a fresh terminal after a restore: it puts the
// terminal in the state Pi left it in and shows the screen as it was.
//   before: what Pi wrote up to the last time it drew its whole screen. Only what that set is kept (each mode as it
//           was set last, the last title): not the text, which is no longer on the screen.
//   screen: what it wrote from then on, starting with the whole screen. Kept as it is, but for the questions: Pi
//           has had its answers, and a second answer would arrive as typed input.
export function terminalPrelude(before, screen) {
  const latin1 = (chunks) => { let text = ""; for (const c of chunks) for (let i = 0; i < c.length; i += 8192) text += String.fromCharCode(...c.subarray(i, i + 8192)); return text; }; // bytes as characters
  const set = new Map(); // what was set -> the sequence that set it last, in the order of those
  const keep = (what, sequence) => { set.delete(what); set.set(what, sequence); };
  for (const [sequence, modes, to] of latin1(before).matchAll(SETTINGS)) {
    if (modes) for (const mode of modes.split(";")) keep(`?${mode}`, `\x1b[?${mode}${to}`);
    else keep(sequence.startsWith("\x1b]") ? "title" : sequence.length === 2 ? "keypad" : sequence, sequence);
  }
  return Uint8Array.from([...set.values()].join("") + latin1(screen).replace(QUERIES, ""), (ch) => ch.charCodeAt(0));
}
