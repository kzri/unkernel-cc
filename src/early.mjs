// Runs while the browser is still reading the rest of this file. scripts/build.mjs puts it, as a plain script, after
// the kernel, the Alpine image and the snapshot and before the Claude Code disk, which is two thirds of the file.
// It starts the worker and hands it those three parts, so that the saved machine is being unpacked (0.4 s of work)
// while the disk is still coming in. main.mjs carries on from window.__early.
//
// Nothing is taken out of the page before the worker has said that it runs: if it never does, everything is still
// there for main.mjs to start the machine the other way.
(() => {
  const query = new URLSearchParams(location.search);
  // Not when the snapshot is not going to be used (see createMachine in vm.mjs), or without a worker.
  const off = query.get("early") === "0" || query.get("start") === "cold" || query.get("mode") === "inline" || query.get("trust") === "ask"
    || query.get("jit") === "1" || query.has("settings") || query.has("env");
  const source = document.getElementById("worker-src")?.textContent;
  if (off || !source || !document.getElementById("snapshot") || !Uint8Array.fromBase64) return;
  try {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const worker = new Worker(url);
    // messages: what the worker has said so far, for machine.mjs to read; sent: the three parts are with the worker;
    // closed: main.mjs has taken over, and takes the parts itself if they are still here
    const early = (window.__early = { worker, messages: [], error: null, sent: false, closed: false, startedAt: performance.now(), sentAt: 0 });
    worker.onerror = (e) => { early.error = e.message || "the worker failed to start"; };
    worker.onmessage = ({ data }) => {
      early.messages.push(data);
      if (data?.event !== "ready" || early.sent || early.closed) return;
      const parts = {};
      for (const id of ["kernel", "distro", "snapshot"]) {
        const el = document.getElementById(id);
        parts[id] = Uint8Array.fromBase64(el.textContent).buffer;
        el.remove();
      }
      worker.postMessage({ id: 0, method: "prepare", args: [parts] }, Object.values(parts));
      early.sent = true;
      early.sentAt = performance.now();
      URL.revokeObjectURL(url);
    };
  } catch (err) {
    window.__early = null;
    console.warn("unkernel-cc: could not start the worker ahead of time:", err);
  }
})();
