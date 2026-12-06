// Runs the Linux inside a Web Worker, on a different thread from the page (rendering, key input), so neither blocks the other.
// It talks to the page through postMessage only.
import { createMachine } from "./vm.mjs";

let machine = null;
const procs = new Map(); // terminal id -> running program
self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === "boot") {
      machine = await createMachine(
        { kernel: new Uint8Array(m.kernel), distro: new Uint8Array(m.distro), disk: new Uint8Array(m.disk) },
        {
          onBridge: (entry) => postMessage({ type: "bridge", entry }), test: m.test, files: m.files,
          // send work folder changes to the page (the page saves them; file contents are transferred, not copied)
          onFiles: (puts, dels) => postMessage({ type: "files", puts, dels }, puts.filter(([, f]) => f.data).map(([, f]) => f.data.buffer)),
        },
      );
      postMessage({ type: "booted" });
    } else if (m.type === "key") machine.setKey(m.key);
    else if (m.type === "exec") postMessage({ type: "execResult", id: m.id, text: await machine.exec(m.script) });
    else if (m.type === "spawn") {
      procs.set(m.id, await machine.spawn(m.kind, m, (bytes) => {
        const copy = bytes.slice(); // the buffer belongs to the kernel side, so pass a copy
        postMessage({ type: "output", id: m.id, bytes: copy }, [copy.buffer]);
      }, () => { procs.delete(m.id); postMessage({ type: "ended", id: m.id }); }));
    } else if (m.type === "input") procs.get(m.id)?.write(m.data);
    else if (m.type === "resize") procs.get(m.id)?.resize(m.cols, m.rows);
    else if (m.type === "kill") procs.get(m.id)?.kill();
  } catch (err) {
    postMessage({ type: "error", during: m.type, message: String(err?.message ?? err) });
  }
};
postMessage({ type: "ready" });
