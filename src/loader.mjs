// Takes the embedded parts (kernel, Alpine image, Claude Code disk, and the snapshot if the build has one) out of the page.
// Each is a <script type="application/octet-stream" id="..."> holding base64. Nothing is unpacked here: the kernel
// and Alpine are gzipped and the machine inflates them on its own thread (vm.mjs); the disk is stored packed
// (lazy-disk.mjs) and is unpacked piece by piece later, as the guest reads it; the snapshot stays packed until the
// machine is resumed from it. Parts that early.mjs has handed to the worker already are no longer in the page.

const decode = async (text) => (Uint8Array.fromBase64
  ? Uint8Array.fromBase64(text)                                                             // native and fast: about 0.1 s for 250 MB
  : new Uint8Array(await (await fetch("data:application/octet-stream;base64," + text)).arrayBuffer()));

export async function unpackParts(doc = document) {
  const parts = {};
  await Promise.all(["kernel", "distro", "disk", "snapshot"].map(async (id) => {
    const el = doc.getElementById(id);
    if (!el) return;
    parts[id] = await decode(el.textContent);
    el.remove(); // the text is no longer needed: let the browser free it (215 MB less memory, measured)
  }));
  return parts;
}
