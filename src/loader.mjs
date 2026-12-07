// Takes the embedded parts (kernel, Alpine image, Claude Code disk, and the snapshot if the build has one) out of the page.
// Each is a <script type="application/octet-stream" id="..."> holding base64. The kernel and Alpine are gzipped;
// the disk is stored packed (lazy-disk.mjs) and is unpacked piece by piece later, as the guest reads it;
// the snapshot stays packed until the machine is resumed from it (vm.mjs), off the page thread.

const decode = async (text) => (Uint8Array.fromBase64
  ? Uint8Array.fromBase64(text)                                                             // native and fast: about 0.1 s for 250 MB
  : new Uint8Array(await (await fetch("data:application/octet-stream;base64," + text)).arrayBuffer()));
const gunzip = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

async function take(doc, id) {
  const el = doc.getElementById(id);
  if (!el) throw new Error(`this page has no embedded "${id}"`);
  const bytes = await decode(el.textContent);
  el.remove(); // the text is no longer needed: let the browser free it (215 MB less memory, measured)
  return bytes;
}

export async function unpackParts(doc = document) {
  const [kernel, distro, disk, snapshot] = await Promise.all([
    take(doc, "kernel").then(gunzip), take(doc, "distro").then(gunzip), take(doc, "disk"),
    doc.getElementById("snapshot") ? take(doc, "snapshot") : null,
  ]);
  return { kernel, distro, disk, ...(snapshot ? { snapshot } : {}) };
}
