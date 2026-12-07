// The page's handle on the Linux machine. Normally the machine runs in a Web Worker (worker.mjs) and this talks to it
// with messages; where a Worker cannot be started it runs on the page thread instead. Both look the same to the caller.
import { createMachine } from "./vm.mjs";

// parts: { kernel, distro, disk, snapshot? } (Uint8Arrays; they are handed over to the worker and unusable here afterwards)
// options: { files, test, onBridge(entry), onFiles(puts, dels) }
// workerSource: the worker script as text, or null to run on the page thread
// early: the worker that early.mjs started while the page was loading, if it did. When early.sent is set, that worker
//        has the kernel, the Alpine image and the snapshot already, and parts holds only the disk.
export async function startMachine(parts, options, workerSource, early = null) {
  if (workerSource || early) {
    try {
      return await inWorker(parts, options, workerSource, early);
    } catch (err) {
      if (early?.sent || parts.disk.buffer.byteLength === 0) throw err; // the data is with the worker already: nothing to fall back on
      console.warn("The worker could not start; running on the page thread instead:", err);
    }
  }
  const machine = await createMachine(parts, options);
  return { ...machine, mode: "inline" };
}

async function inWorker(parts, { files, test, onBridge, onFiles }, source, early) {
  // A classic worker from a blob: URL. A page opened from file:// cannot start a module worker this way.
  const url = early ? null : URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = early ? early.worker : new Worker(url);
  const calls = new Map();     // call id -> { resolve, reject }
  const terminals = new Map(); // terminal id -> { onOutput, onEnded }
  let lastId = 0;
  let ready;
  const whenReady = new Promise((resolve, reject) => { ready = { resolve, reject }; });
  const timer = setTimeout(() => ready.reject(new Error("the worker did not start within 8 s")), 8000);

  worker.onerror = (e) => { // failed to load or threw at the top level
    const err = new Error(e.message || "the worker failed to start");
    ready.reject(err);
    for (const call of calls.values()) call.reject(err);
    calls.clear();
  };
  worker.onmessage = ({ data: m }) => {
    if (m.event === "output") terminals.get(m.id)?.onOutput(m.bytes);
    else if (m.event === "ended") { const t = terminals.get(m.id); terminals.delete(m.id); t?.onEnded(); }
    else if (m.event === "bridge") onBridge?.(m.entry);
    else if (m.event === "files") onFiles?.(m.puts, m.dels);
    else if (m.event === "ready") ready.resolve();
    else if (calls.has(m.id)) {
      const call = calls.get(m.id);
      calls.delete(m.id);
      "error" in m ? call.reject(new Error(m.error)) : call.resolve(m.value);
    }
  };
  const call = (method, args = [], transfer = []) => new Promise((resolve, reject) => {
    const id = ++lastId;
    calls.set(id, { resolve, reject });
    worker.postMessage({ id, method, args }, transfer);
  });
  if (early) { // what the worker said before this took over
    if (early.error) worker.onerror({ message: early.error });
    for (const m of early.messages.splice(0)) worker.onmessage({ data: m });
  }

  try {
    await whenReady;
  } catch (err) {
    worker.terminate();
    throw err;
  } finally {
    clearTimeout(timer);
    if (url) URL.revokeObjectURL(url);
  }
  const buffers = Object.fromEntries(Object.entries(parts).map(([name, bytes]) => [name, bytes.buffer]));
  const info = await call("boot", [{ ...buffers, files, test }], Object.values(buffers)); // transferred, not copied (about 270 MB)

  return {
    mode: "worker",
    info,
    setKey: (key) => call("setKey", [key]),
    async spawn(kind, size, onOutput, onEnded) {
      const id = ++lastId;
      terminals.set(id, { onOutput, onEnded });
      const { resumed } = await call("spawn", [id, kind, size]);
      return {
        resumed,
        write: (data) => { call("write", [id, data]); },
        resize: (cols, rows) => { call("resize", [id, cols, rows]); },
        kill: (signal) => { call("kill", [id, signal]); },
      };
    },
    exec: (script, options) => call("exec", [script, options]),
    putFile: (path, bytes) => call("putFile", [path, bytes], [bytes.buffer]),
    archive: () => call("archive"),
    stats: () => call("stats"),
  };
}
