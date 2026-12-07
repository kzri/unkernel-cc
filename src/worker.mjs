// Runs the Linux inside a Web Worker, on a different thread from the page (rendering, key input), so neither blocks the other.
// It talks to the page through postMessage only: calls ({ id, method, args }) answered with { id, value } or { id, error },
// and events ({ event, ... }) for terminal output, API calls and work folder changes. machine.mjs is the other end.
import { createMachine, prepareSnapshot } from "./vm.mjs";

let machine = null;
let early = null;        // parts that came ahead of boot (prepare)
const procs = new Map(); // terminal id -> running program
const u8 = (buffer) => new Uint8Array(buffer);

const methods = {
  // The page calls this while it is still loading (early.mjs): the kernel, the Alpine image and the snapshot are
  // there, the Claude Code disk is not. Start on what takes long, unpacking the saved machine; boot waits for it.
  prepare({ kernel, distro, snapshot }) {
    early = { kernel: u8(kernel), distro: u8(distro), snapshot: prepareSnapshot(u8(snapshot)) };
    early.snapshot.catch(() => {}); // a failure is reported by boot, which then starts the machine without it
  },
  async boot({ kernel, distro, disk, snapshot, files, test }) {
    const parts = {
      kernel: kernel ? u8(kernel) : early?.kernel, distro: distro ? u8(distro) : early?.distro, disk: u8(disk),
      ...(snapshot ? { snapshot: u8(snapshot) } : early ? { snapshot: early.snapshot } : {}),
    };
    early = null;
    machine = await createMachine(parts, {
      files, test,
      onBridge: (entry) => postMessage({ event: "bridge", entry }),
      // file contents are transferred, not copied
      onFiles: (puts, dels) => postMessage({ event: "files", puts, dels }, puts.filter(([, f]) => f.data).map(([, f]) => f.data.buffer)),
    });
    return machine.info;
  },
  setKey: (key) => machine.setKey(key),
  async spawn(id, kind, size) {
    const proc = await machine.spawn(kind, size, (bytes) => {
      const copy = bytes.slice(); // the buffer belongs to the kernel side, so pass a copy
      postMessage({ event: "output", id, bytes: copy }, [copy.buffer]);
    }, () => { procs.delete(id); postMessage({ event: "ended", id }); });
    procs.set(id, proc);
    return { resumed: proc.resumed };
  },
  write: (id, data) => procs.get(id)?.write(data),
  resize: (id, cols, rows) => procs.get(id)?.resize(cols, rows),
  kill: (id, signal) => procs.get(id)?.kill(signal),
  exec: (script, options) => machine.exec(script, options),
  putFile: (path, bytes) => machine.putFile(path, bytes),
  archive: () => machine.archive(),
  stats: () => machine.stats(),
};

self.onmessage = async ({ data: { id, method, args } }) => {
  try {
    const value = await methods[method](...args);
    postMessage({ id, value }, value instanceof Uint8Array ? [value.buffer] : []);
  } catch (err) {
    postMessage({ id, error: String(err?.message ?? err) });
  }
};
postMessage({ event: "ready" });
