// Checks that run inside the page, started with ?selftest=<suite> and driven by scripts/e2e.mjs in a headless Chrome.
// No real key is used: suites either run against the built-in mock API (?mock=1) or send a fake key and expect a 401.
// The result is written to #selftest-out as JSON: { suite, mode, start, checks: [{ name, ok, detail }], timings, load },
// and <html data-selftest="done"> says that it is there.

// Screen text without styling. Spaces are sometimes drawn as cursor moves, so patterns should allow them to be missing.
const plain = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]/g, "");
const REJECTED = /Error:401.*authentication_error/; // what Pi shows of a 401, as screen() gives it
const INPUT_SCREEN = /\/\s*commands/; // in the key hints under Pi's name, which it draws with its input field: it is ready for input

export async function runSelftest(suite, app) {
  const { $, sleep } = app;
  const checks = [], timings = {};
  const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail: String(detail) }); return !!ok; };
  const out = { agent: "", shell: "" };
  const decoders = { agent: new TextDecoder(), shell: new TextDecoder() };
  for (const k of ["agent", "shell"]) app.taps[k] = (bytes) => { out[k] += plain(decoders[k].decode(bytes, { stream: true })); };
  const until = async (which, re, ms, from = 0) => {
    const t = performance.now();
    while (performance.now() - t < ms) { if (re.test(out[which].slice(from))) return performance.now() - t; await sleep(20); }
    return NaN;
  };
  // What a terminal shows now, without any white space (Pi wraps lines where it sees fit). Pi draws only the lines
  // that change, so what it writes is not the text that ends up on its screen: a line that was there before is not
  // written again. Whatever is not new on a blank part of the screen is looked for here.
  const screen = (which) => { const b = app.terms[which].buffer.active; let text = ""; for (let y = 0; y < b.length; y++) text += b.getLine(y)?.translateToString(true) ?? ""; return text.replace(/\s+/g, ""); };
  const untilScreen = async (which, re, ms) => { const t = performance.now(); while (performance.now() - t < ms) { if (re.test(screen(which))) return performance.now() - t; await sleep(20); } return NaN; };
  // The mock numbers each reply with the length of the conversation, and older replies stay on the screen,
  // so "a new reply has ended" means: an end marker with a larger number than before.
  const replyId = (re = /END-OF-MOCK-(\d+)/g) => Math.max(0, ...[...screen("agent").matchAll(re)].map((m) => Number(m[1])));
  const untilReply = async (after, ms, re) => { const t = performance.now(); while (performance.now() - t < ms) { if (replyId(re) > after) return performance.now() - t; await sleep(20); } return NaN; };
  const visible = (id) => !$(id).hidden && $(id).getClientRects().length > 0;
  const waitFor = async (test, ms = 3000) => { for (const t = performance.now(); performance.now() - t < ms; await sleep(30)) if (test()) return true; return !!test(); };
  const viewerLines = () => [...$("viewer-text").querySelectorAll(".l")].map((l) => l.textContent);
  // Stand-ins for what a test must not really do: write the clipboard, open a tab
  const copied = [], opened = [];
  const stubClipboard = () => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied.push(text); } } }); };
  const stubOpen = () => { window.open = (url, target, features) => { opened.push({ url, target, features }); return null; }; };
  const rows = () => [...$("tree").querySelectorAll(".row")].map((r) => r.querySelector(".name").textContent + (r.classList.contains("dir") ? "/" : ""));
  const start = async () => { $("remember").checked = false; await app.begin("selftest-fake-key"); await sleep(300); };
  const ready = async () => { await app.started; return until("agent", INPUT_SCREEN, 120000); };
  const shellRun = async (command, marker) => { const from = out.shell.length; app.shell.write(command + "\n"); return until("shell", marker, 20000, from); };

  try {
    if (suite === "smoke") {
      // The key screen
      check("the key screen is shown first", visible("gate") && visible("key"));
      $("key").value = String.fromCharCode(0xff4b, 0xff45, 0xff59); // full-width "key": cannot go in an HTTP header
      $("key-form").requestSubmit(); await sleep(200);
      check("a key with unusable characters is refused before anything is sent", /can't be used/.test($("msg").textContent) && visible("gate"), $("msg").textContent);
      $("key-show").click();
      check("Show reveals the key field, Hide masks it again", $("key").type === "text" && $("key-show").textContent === "Hide");
      $("key-show").click();
      check("the key field is masked", $("key").type === "password");
      // Startup behind the key screen
      const toInput = await ready();
      timings.pageOpenToInput = performance.now() - 0;
      check("Linux runs in a Worker and Pi reaches its input screen", Number.isFinite(toInput), `mode ${app.machine.mode}`);
      const { start, note } = app.machine.info;
      if (app.params.get("start") === "cold") check("asked to start cold: the machine boots and Pi is started", start === "booted", start);
      else check("a snapshot in the build is resumed (or there is none)", note === "", `${start}; ${note}`);
      check("Pi does not ask whether the work folder is trusted", !/trust/i.test(out.agent));
      if (start === "restored" && app.machine.mode === "worker") check("the snapshot went to the worker while the page was still loading", app.timeline.earlySent < app.timeline.scriptStart, `handed over at ${Math.round(app.timeline.earlySent)} ms, page script at ${Math.round(app.timeline.scriptStart)} ms`);
      if (start === "restored") check("a resumed Pi is ready as soon as it is taken over", app.timeline.agentReady - app.timeline.launched < 100, `${Math.round(app.timeline.agentReady - app.timeline.launched)} ms after the launch`);
      for (const t = performance.now(); performance.now() - t < 3000 && !/Ready/.test($("boot").textContent);) await sleep(50);
      check("startup progress reports Ready once the input screen is drawn", /Ready/.test($("boot").textContent), $("boot").textContent);
      check("and marks the startup as done", $("system").dataset.state === "done" && $("boot-progress").getAttribute("aria-valuenow") === "100", $("system").dataset.state);
      const names = [...$("map-labels").children].filter((p) => p.getClientRects().length).map((p) => p.dataset.part);
      check("the picture of the file names each embedded part", names.join(" ") === (start === "restored" ? "kernel distro snapshot disk" : names.join(" ")) && names.length >= 3, names.join(" "));
      check("and is filled once the file has been read", await waitFor(() => { const c = $("map-cells"), corner = c.getContext("2d").getImageData(c.width - 30, c.height - 30, 30, 30).data; return corner.some((value, i) => i % 4 === 3 && value > 120); })); // (what is not read yet is drawn at 13%)
      check("the key screen says what is running and how long it took", /^(Resumed|Started) in \d+\.\d s, Pi \d+\.\d+\.\d+, Linux \d+\./.test($("boot-facts").textContent), $("boot-facts").textContent);
      check("versions are shown in the status bar", /Pi \d+\.\d+\.\d+ . Linux \d+\./.test($("st-version").textContent), $("st-version").textContent);
      // The browser itself keeps requests to the API's address, on the page and in a worker like the one Linux runs in
      const refusals = `addEventListener("securitypolicyviolation", (e) => { if (e.effectiveDirective === "connect-src") tell(e.blockedURI); });`;
      const elsewhere = [new URL(app.api).origin + ".blocked.invalid/x", "https://blocked.invalid/x"];
      const onPage = [], inWorker = [];
      document.addEventListener("securitypolicyviolation", (e) => { if (e.effectiveDirective === "connect-src") onPage.push(e.blockedURI); });
      const probe = URL.createObjectURL(new Blob([`const tell = (uri) => postMessage(uri); ${refusals} for (const url of ${JSON.stringify(elsewhere)}) fetch(url).catch(() => {});`], { type: "text/javascript" }));
      const worker = new Worker(probe); worker.onmessage = ({ data }) => inWorker.push(data);
      for (const url of elsewhere) fetch(url).catch(() => {});
      check("the browser refuses requests to any other address, from the page and from its worker", await waitFor(() => onPage.length === 2 && inWorker.length === 2), `page ${JSON.stringify(onPage)}, worker ${JSON.stringify(inWorker)}`);
      worker.terminate(); URL.revokeObjectURL(probe);
      // Entering the key
      $("key").value = "  sk-ant-selftest\n"; $("remember").checked = false;
      $("key-form").requestSubmit();
      const t = performance.now(); while (visible("gate") && performance.now() - t < 10000) await sleep(50);
      check("pressing Start with an accepted key reveals the work screen", !visible("gate") && visible("term") && visible("shell") && visible("status"));
      check("nothing is saved when the box is unchecked", app.savedKey.get() === "");
      check("the key field is emptied", $("key").value === "");
      await sleep(600);
      check("the status bar says Ready", $("st-state").dataset.state === "ready", $("st-state-text").textContent);
      const asksBeforeLeaving = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
      check("with nothing to lose, the tab closes without a question", !asksBeforeLeaving());
      // A prompt goes through the bridge and the reply is shown
      const calls = app.bridgeLog.length;
      app.agent.write("say pong"); await sleep(300);
      const sent = performance.now(); app.agent.write("\r");
      const reply = await untilReply(0, 60000);
      timings.enterToReplyEnd = performance.now() - sent;
      check("a prompt reaches the API through the bridge", app.bridgeLog.length > calls, app.bridgeLog.slice(calls).map((e) => `${e.method} ${e.path.split("?")[0]} ${e.status}`).join(", "));
      check("the streamed reply is shown", Number.isFinite(reply));
      await sleep(400);
      check("the status bar reports the API call", /API 200 in .+ request/.test($("st-api").textContent), $("st-api").textContent);
      check("and draws a bar for each call", $("st-api-spark").children.length >= 1 && $("st-api-spark").children.length <= 16 && visible("st-api-spark"), `${$("st-api-spark").children.length} bars`);
      check("once there is a conversation, the browser asks before the tab is closed", asksBeforeLeaving());
      // The tool loop: the mock asks for a shell command, Pi runs it (it needs bash for that) and reports back
      const seen = replyId();
      app.agent.write("mock-tool: echo $((6*7)) > tool.txt"); await sleep(300); app.agent.write("\r");
      const looped = await untilReply(seen, 90000);
      const made = await app.machine.exec("cat tool.txt 2>&1");
      check("Pi runs a shell command when the model asks for one", Number.isFinite(looped) && made === "42", made);
      await sleep(900);
      check("the file it wrote appears in the list", [...$("tree").querySelectorAll(".row .name")].some((n) => n.textContent === "tool.txt"));
      await app.machine.exec("rm -f tool.txt");
      // Exit and restart
      app.agent.kill(); await sleep(1500);
      check("when Pi exits, a Restart prompt is shown", visible("ended") && $("st-state").dataset.state === "ended");
      const before = out.agent.length;
      $("again").click();
      check("Restart starts Pi again", Number.isFinite(await until("agent", INPUT_SCREEN, 60000, before)) && !visible("ended"));
    }

    else if (suite === "gate") { // the key screen once everything behind it is ready (also used for screenshots)
      check("Pi is ready behind the key screen", Number.isFinite(await ready()) && visible("gate"));
      check("a snapshot in the build is resumed (or there is none)", app.machine.info.note === "", `${app.machine.info.start}; ${app.machine.info.note}`);
      if (app.params.get("early") === "0") check("without the early start, the page hands everything to the worker itself", app.timeline.earlyStart === undefined && app.machine.mode === "worker", `mode ${app.machine.mode}`);
      await waitFor(() => /Ready/.test($("boot").textContent));
      check("startup progress reports Ready", /Ready/.test($("boot").textContent) && $("boot-bar").style.width === "100%", $("boot").textContent);
      if (app.params.get("fill")) { $("key").value = "sk-ant-example-key-0123456789"; $("msg").textContent = "Saved key loaded. Press Start."; await sleep(1200); }
    }

    else if (suite === "demo") { // a populated work screen, for screenshots (&view=<path> opens a file, &title=<text> sets a session title, &talk=1 has a reply under way, &talk=end a finished one, &end=1 ends Pi, &press=<id> presses a button, &side=hidden hides the right column)
      check("Pi is ready", Number.isFinite(await ready()));
      await start();
      await app.machine.exec("mkdir -p src tests docs && printf 'def answer():\\n    return 6 * 7\\n\\n\\nif __name__ == \"__main__\":\\n    print(answer())\\n' > src/main.py && printf 'from src.main import answer\\n\\n\\ndef test_answer():\\n    assert answer() == 42\\n' > tests/test_main.py && printf '# demo\\n\\nA small project.\\n' > README.md && printf '# Notes\\n' > docs/notes.md");
      await shellRun("ls -la && echo listed-$((1+1))", /listed-2/);
      await sleep(1200);
      if (app.params.get("view")) { await app.openFile(app.params.get("view")); await sleep(300); }
      if (app.params.get("title")) { app.terms.agent.write(`\x1b]0;\u03c0 - ${app.params.get("title")} - work\x07`); app.terms.agent.options.linkHandler.hover(new MouseEvent("mousemove"), "https://pi.dev/"); await sleep(200); }
      if (app.params.get("talk")) { app.agent.write("mock-tool: cat src/main.py"); await sleep(300); app.agent.write("\r"); await sleep(app.params.get("talk") === "end" ? 14000 : 3000); }
      if (app.params.get("side") === "hidden") { $("side-toggle").click(); await sleep(600); }
      if (app.params.get("end")) { app.agent.kill(); await sleep(1500); }
      if (app.params.get("press")) { $(app.params.get("press")).click(); await sleep(300); }
      check("the work folder is listed", rows().length >= 7, rows().join(" "));
    }

    else if (suite === "live") { // against the real API, with a fake key: a 401 proves the path
      const v = await app.verify("invalid-selftest-key");
      check("a fake key is rejected by the API (the page can reach it from here)", v.state === "invalid", JSON.stringify(v));
      const realFetch = window.fetch; // simulate getting no response at all
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      $("key").value = "invalid-selftest-key"; $("key-form").requestSubmit(); await sleep(2600);
      window.fetch = realFetch;
      check("no response: the reason is shown and Start without checking is offered", visible("skip") && /Failed to fetch/.test($("msg").textContent), $("msg").textContent);
      $("key").value = "invalid-selftest-key"; $("key-form").requestSubmit(); await sleep(2000);
      check("a rejected key keeps the key screen", visible("gate") && /rejected/.test($("msg").textContent), $("msg").textContent);
      check("Pi is ready", Number.isFinite(await ready()));
      await start();
      const calls = app.bridgeLog.length;
      app.agent.write("say pong"); await sleep(300);
      const sent = performance.now(); app.agent.write("\r");
      while (app.bridgeLog.length === calls && performance.now() - sent < 60000) await sleep(20);
      timings.enterToApi = app.bridgeLog.length > calls ? app.bridgeLog[calls].at - sent : NaN;
      check("Pi's request reaches api.anthropic.com from a page opened from disk", app.bridgeLog[calls]?.status === 401, JSON.stringify(app.bridgeLog[calls] ?? null));
      check("Pi reports the rejected key", Number.isFinite(await untilScreen("agent", REJECTED, 30000)));
      await sleep(300);
      check("the status bar flags the failed call", $("st-api").classList.contains("warn") && /API 401/.test($("st-api").textContent), $("st-api").textContent);
    }

    else if (suite === "gateway") { // a page built for a gateway (API_URL=...), with scripts/fake-gateway.mjs as the gateway; ?key= is its key
      const host = new URL(app.api).host;
      check("the page was built for a gateway", app.api !== "https://api.anthropic.com" && !app.TEST.mock, app.api);
      check("the key screen says where the key goes, and nowhere names another place", $("key-hint").textContent.includes(`sent only to ${host}.`) && document.querySelector('label[for="key"]').textContent === "API key" && !/anthropic\.com/.test($("gate").textContent), `${document.querySelector('label[for="key"]').textContent} | ${$("key-hint").textContent}`);
      $("key").value = "sk-not-the-key"; $("remember").checked = false; $("key-form").requestSubmit();
      check("a key the gateway does not know keeps the key screen", await waitFor(() => /rejected/.test($("msg").textContent), 8000) && visible("gate"), $("msg").textContent);
      check("Pi is ready", Number.isFinite(await ready()));
      $("key").value = app.params.get("key"); $("key-form").requestSubmit();
      check("the gateway's key is accepted", await waitFor(() => !visible("gate"), 10000), $("msg").textContent);
      const calls = app.bridgeLog.length;
      app.agent.write("say pong"); await sleep(300); app.agent.write("\r");
      const reply = await untilReply(0, 60000);
      const made = app.bridgeLog.slice(calls);
      check("a prompt is answered through the gateway", Number.isFinite(reply) && made.some((e) => e.status === 200 && e.path.startsWith("/v1/messages")), made.map((e) => `${e.method} ${e.path.split("?")[0]} ${e.status}`).join(", "));
      const seen = await (await fetch(`${app.api}/_seen`)).json(); // what the stand-in gateway was sent
      const messages = seen.filter((r) => r.path.startsWith("/v1/messages"));
      check("the gateway got Pi's requests under the address the page was built with", messages.length > 0 && messages.every((r) => r.accepted && r.version), JSON.stringify(messages[0] ?? null));
      // (Pi asks for the gateway's models too, with another limit. Nothing sent to a gateway declares a browser.)
      const checks = seen.filter((r) => r.path === "/v1/models?limit=1"); // the page's own checks of a key
      check("the key went as a bearer token, never in Anthropic's own header", seen.length >= 3 && seen.every((r) => r.authorization === "Bearer" && !r.xApiKey && !r.browserHeader) && checks.length === 2 && seen.filter((r) => !r.accepted).length === 1, JSON.stringify(seen.map((r) => [r.path.split("?")[0], r.authorization, r.accepted, r.xApiKey, r.browserHeader])));
      check("the work screen names the gateway", $("egress-host").textContent === host && $("st-api").dataset.tip.includes(host) && /API 200 in/.test($("st-api").textContent), `${$("egress-host").textContent} | ${$("st-api").textContent}`);
    }

    else if (suite === "layout") {
      await app.started; await start();
      const width = (id) => $(id).getBoundingClientRect().width, height = (id) => $(id).getBoundingClientRect().height;
      const share = () => width("side") / $("panes").getBoundingClientRect().width * 100;
      check("the default split is 70 : 30", Math.abs(share() - 30) < 1, `${(100 - share()).toFixed(1)} : ${share().toFixed(1)}`);
      check("the shell takes the lower half of the right column", Math.abs(height("shell-pane") / height("side") * 100 - 50) < 2);
      const colsBefore = app.terms.agent.cols;
      $("split-x").focus();
      for (let i = 0; i < 5; i++) $("split-x").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await sleep(400);
      check("the divider can be moved with the keyboard", Math.abs(share() - 40) < 1, share().toFixed(1));
      check("the terminal is refitted to its new width", app.terms.agent.cols < colsBefore, `${colsBefore} -> ${app.terms.agent.cols} columns`);
      check("the size is remembered", JSON.parse(localStorage.getItem("unkernel-cc:layout") ?? "{}").side === 40, localStorage.getItem("unkernel-cc:layout"));
      $("split-x").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await sleep(300);
      check("double-click resets the divider", Math.abs(share() - 30) < 1, share().toFixed(1));
      const wide = app.terms.agent.cols;
      $("side-toggle").click(); await sleep(400);
      check("Hide panel gives Pi the whole width", !visible("side") && app.terms.agent.cols > wide * 1.3 && $("side-toggle").textContent === "Show panel", `${wide} -> ${app.terms.agent.cols} columns`);
      check("that is remembered too", JSON.parse(localStorage.getItem("unkernel-cc:layout") ?? "{}").sideHidden === true);
      $("side-toggle").click(); await sleep(400);
      check("Show panel brings the files and the shell back", visible("side") && app.terms.agent.cols === wide && app.terms.shell.cols > 10, `${app.terms.agent.cols} columns, shell ${app.terms.shell.cols}`);
      $("help").click(); await sleep(100);
      check("the tips open under the top bar", visible("help-pop") && $("help").getAttribute("aria-expanded") === "true" && /drag/.test($("help-pop").textContent));
      $("term").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); await sleep(50);
      check("a press anywhere else closes them", !visible("help-pop") && $("help").getAttribute("aria-expanded") === "false");
      $("help").click(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await sleep(50);
      check("so does Escape", !visible("help-pop"));
      $("upload").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); await sleep(700);
      const tip = document.querySelector(".tip");
      const inView = (el) => { const b = el.getBoundingClientRect(); return b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && b.width > 0; };
      check("a button says what it does when the pointer rests on it", tip.classList.contains("on") && tip.textContent === $("upload").dataset.tip && inView(tip), tip.textContent);
      $("upload").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); await sleep(50);
      check("and stops saying it when pressed", tip.hidden);
      // Light and dark: the page, both terminals and the choice for the next time
      const luminance = (colour) => { const [r, g, b] = colour.match(/[\d.]+/g).map(Number); return (r + g + b) / 765; };
      const look = () => ({ page: luminance(getComputedStyle(document.body).backgroundColor) > .5, agent: app.terms.agent.options.theme.background === "#ffffff", shell: app.terms.shell.options.theme.background === "#ffffff" });
      const toggle = document.querySelector("#appbar .theme-toggle"), at = look();
      toggle.click(); await sleep(100);
      const other = look();
      check("the page and its terminals change between light and dark together", new Set(Object.values(at)).size === 1 && new Set(Object.values(other)).size === 1 && at.page !== other.page, JSON.stringify([at, other]));
      check("the choice is remembered", JSON.parse(localStorage.getItem("unkernel-cc:layout") ?? "{}").theme === (other.page ? "light" : "dark"), localStorage.getItem("unkernel-cc:layout"));
      toggle.click();
      check("the shell runs commands in the work folder", Number.isFinite(await shellRun("pwd; echo SHELL-$((6*7))", /\/home\/user\/work[\s\S]*SHELL-42/)));
      const before = out.shell.length; app.shell.write("exit\n"); await sleep(1500);
      check("the shell is reopened after exit", !!app.shell && Number.isFinite(await shellRun("echo BACK-$((1+1))", /BACK-2/)), `${out.shell.length - before} bytes since exit`);
      check("Pi runs alongside", Number.isFinite(await until("agent", INPUT_SCREEN, 60000)));
      localStorage.removeItem("unkernel-cc:layout");
    }

    else if (suite === "terminal") { // what a program asks of its terminal: the clipboard, links, the title
      check("Pi is ready", Number.isFinite(await ready()));
      await start(); await sleep(500);
      stubClipboard(); stubOpen();
      const write = (term, data) => new Promise((done) => app.terms[term].write(data, done));
      const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
      // The clipboard (OSC 52). Pi sends this when text is selected with the mouse and copied.
      await write("agent", `\x1b]52;c;${b64("héllo wörld")}\x07`); await sleep(200);
      check("a program can set the clipboard, and the status bar says so", copied.at(-1) === "héllo wörld" && /Copied 11 characters/.test($("st-note").textContent), `${JSON.stringify(copied)}; ${$("st-note").textContent}`);
      await write("shell", `\x1b]52;c;${b64("from the shell")}\x1b\\`); await sleep(200);
      check("so can a program in the shell", copied.at(-1) === "from the shell");
      const before = copied.length;
      await write("agent", "\x1b]52;c;?\x07"); await write("agent", "\x1b]52;c;not base64!\x07"); await sleep(200);
      check("a request to read the clipboard is not answered", copied.length === before);
      navigator.clipboard.writeText = async () => { throw new DOMException("denied", "NotAllowedError"); };
      document.execCommand = () => false;
      await write("agent", `\x1b]52;c;${b64("x")}\x07`); await sleep(200);
      check("when the browser refuses, that is said too", /did not allow copying/.test($("st-note").textContent) && $("st-note").classList.contains("warn"), $("st-note").textContent);
      // Links (OSC 8): how a program marks the addresses in its output.
      const links = app.terms.agent.options.linkHandler;
      links.hover(new MouseEvent("mousemove"), "https://example.com/docs?a=1"); await sleep(100);
      check("the status bar shows where a link leads while the pointer is on it", $("st-note").textContent === "Open https://example.com/docs?a=1", $("st-note").textContent);
      links.activate(new MouseEvent("click"), "https://example.com/docs?a=1");
      check("a click opens it in a new tab, cut off from this page", opened.length === 1 && opened[0].url === "https://example.com/docs?a=1" && opened[0].target === "_blank" && /noopener/.test(opened[0].features), JSON.stringify(opened));
      links.leave(new MouseEvent("mouseout"), "https://example.com/docs?a=1"); await sleep(100);
      check("the address goes away with the pointer", !/example\.com/.test($("st-note").textContent), $("st-note").textContent);
      for (const uri of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "not a url"]) links.activate(new MouseEvent("click"), uri);
      check("only web addresses are opened", opened.length === 1, JSON.stringify(opened.slice(1)));
      // The title (OSC 0): a program may name the window after what it is doing, with a mark in front.
      await write("agent", "\x1b]0;\u2733 Fix the login bug\x07"); await sleep(100);
      check("the tab takes the title a program sets", document.title === "\u2733 Fix the login bug · unkernel-cc", document.title);
      check("the topic is shown above Pi, without the mark", $("agent-title").textContent === "Fix the login bug", $("agent-title").textContent);
      await write("agent", "\x1b]0;\u03c0 - Fix the login bug - work\x07"); await sleep(100);
      check("so is the name of Pi's session", $("agent-title").textContent === "Fix the login bug", $("agent-title").textContent);
      await write("agent", "\x1b]0;\u03c0 - work\x07"); await sleep(100);
      check("the title of a session without a name is not repeated there", $("agent-title").textContent === "" && document.title === "\u03c0 - work · unkernel-cc", `${$("agent-title").textContent}|${document.title}`);
      check("the terminals let Option (Shift elsewhere) select text while a program tracks the mouse", app.terms.agent.options.macOptionClickForcesSelection === true);
      const wide = $("term").querySelector(".xterm-rows > div");
      check("the last column is not cut off", getComputedStyle(wide).overflowX === "visible", getComputedStyle(wide).overflowX);
      // The mouse: Pi asks to be told of every movement, and the terminal reports it only while a button is held
      check("Pi is told of the mouse moving only while a button is held", app.terms.agent.modes.mouseTrackingMode === "drag", app.terms.agent.modes.mouseTrackingMode);
      let reports = "";
      const listening = app.terms.agent.onData((data) => { reports += data; });
      const surface = $("term").querySelector(".xterm-screen"), box = surface.getBoundingClientRect();
      for (let i = 0; i < 40; i++) surface.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: box.left + 20 + i * 12, clientY: box.top + 20 + i * 6 }));
      await sleep(300);
      listening.dispose();
      check("moving the pointer over Pi sends it nothing", reports === "", JSON.stringify(reports.slice(0, 80)));
      // With the button held it is told, and what is selected that way is copied
      stubClipboard();
      const lines = app.terms.agent.buffer.active, row = Array.from({ length: app.terms.agent.rows }, (_, y) => lines.getLine(y)?.translateToString(true) ?? "").findIndex((line) => line.includes("interrupt"));
      const column = lines.getLine(row).translateToString(true).indexOf("interrupt");
      const cell = (x, y) => ({ bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: box.left + (x + 0.5) * box.width / app.terms.agent.cols, clientY: box.top + (y + 0.5) * box.height / app.terms.agent.rows });
      surface.dispatchEvent(new MouseEvent("mousedown", cell(column, row)));
      for (let x = column + 1; x <= column + 9; x++) { document.dispatchEvent(new MouseEvent("mousemove", cell(x, row))); await sleep(30); }
      document.dispatchEvent(new MouseEvent("mouseup", { ...cell(column + 9, row), buttons: 0 }));
      check("text selected in Pi with the mouse is copied", await waitFor(() => /interrupt/.test(copied.at(-1) ?? ""), 5000), JSON.stringify(copied.at(-1) ?? null));
      // A file dropped on Pi: uploaded, and its path put into the prompt
      const dropped = new DataTransfer();
      dropped.items.add(new File(["dropped\n"], "drop me.txt"));
      const from = out.agent.length;
      $("agent-pane").dispatchEvent(new DragEvent("dragenter", { dataTransfer: dropped, bubbles: true, cancelable: true }));
      check("dragging a file over Pi shows where it will go", visible("agent-drop"), $("agent-drop").textContent);
      $("agent-pane").dispatchEvent(new DragEvent("drop", { dataTransfer: dropped, bubbles: true, cancelable: true }));
      const named = await until("agent", /drop\\?\s*me\.txt/, 8000, from);
      check("a file dropped on Pi is uploaded and named in the prompt", Number.isFinite(named) && (await app.machine.exec("cat 'drop me.txt'")) === "dropped" && !visible("agent-drop"), out.agent.slice(from).trim().slice(-160));
      await app.machine.exec("rm -f 'drop me.txt'");
    }

    else if (suite === "many") { // a work folder with thousands of files
      await app.started; await start();
      const N = 3000;
      const t0 = performance.now();
      const made = await shellRun(`mkdir -p many && for i in $(seq 1 ${N}); do echo $i > many/f$i.txt; done; echo made-$((1+1))`, /made-2/);
      timings.makeFiles = performance.now() - t0;
      check(`${N} files are made in the shell`, Number.isFinite(made));
      check("all of them are counted", await waitFor(() => app.index.fileCount === N, 30000), `${app.index.fileCount} files`);
      timings.allListed = performance.now() - t0;
      await app.store.settled; await sleep(300);
      timings.allSaved = performance.now() - t0;
      check("all of them are saved", (await app.store.paths()).length === N + 1 && /Saved$/.test($("st-files").textContent), `${(await app.store.paths()).length} saved; ${$("st-files").textContent}`);
      const drawn = $("tree").querySelectorAll(".row").length;
      check("the list draws a limited number of rows and says how many are left out", drawn === 2000 && /1,001 more not shown/.test($("tree").textContent), `${drawn} rows; ${$("tree").querySelector(".more")?.textContent}`);
      const t1 = performance.now();
      $("tree").querySelector('.row[data-path="/many"]').click(); await sleep(50);
      timings.collapse = performance.now() - t1 - 50;
      check("a folder that large can be collapsed", rows().join(" ") === "many/" && !$("tree").querySelector(".more"), `${rows().length} rows`);
      const t2 = performance.now();
      await shellRun("rm -rf many && echo gone-$((1+1))", /gone-2/);
      check("removing them empties the list and the store", await waitFor(() => app.index.fileCount === 0 && rows().length === 0, 30000) && (await app.store.paths()).length === 0, `${app.index.fileCount} files, ${(await app.store.paths()).length} saved`);
      timings.removeFiles = performance.now() - t2;
    }

    else if (suite === "files") {
      await app.started; await start();
      check("an empty work folder shows a hint", visible("empty") && rows().length === 0);
      await shellRun("mkdir -p src docs && echo 'print(6*7)' > src/main.py && printf '# notes\\n' > docs/README.md && echo done-1", /done-1/);
      await sleep(900);
      check("files made in the shell appear in the list, folders first", rows().join(" ") === "docs/ README.md src/ main.py", rows().join(" "));
      const kinds = [...$("tree").querySelectorAll(".row")].map((r) => r.querySelector(".fi").className.match(/i-([a-z-]+)/)[1] + (r.querySelector(".fi").dataset.kind ? `:${r.querySelector(".fi").dataset.kind}` : ""));
      check("each row has an icon for what it is", kinds.join(" ") === "folder-open file-text:text folder-open file-code:code" && getComputedStyle($("tree").querySelector(".fi")).maskImage.includes("svg"), kinds.join(" "));
      check("the status bar counts files and reports them saved", /^2 files . \d+ B . Saved$/.test($("st-files").textContent), $("st-files").textContent);
      [...$("tree").querySelectorAll(".row")].find((r) => r.dataset.path === "/src/main.py").click(); await sleep(500);
      check("code is shown in colour, and the head says how long the file is", $("viewer-text").querySelector(".t-n")?.textContent === "6" && getComputedStyle($("viewer-text").querySelector(".t-n")).color !== getComputedStyle($("viewer-text")).color && $("viewer-size").textContent === "1 line · 11 B" && $("viewer-icon").dataset.kind === "code", `${$("viewer-text").innerHTML} | ${$("viewer-size").textContent}`);
      check("clicking a file shows its contents, one numbered line each", visible("viewer") && viewerLines().join("|") === "print(6*7)" && $("viewer-name").textContent === "src/main.py" && getComputedStyle($("viewer-text").querySelector(".l"), "::before").content.includes("counter"), JSON.stringify(viewerLines()));
      await shellRun("echo 'print(1)' >> src/main.py && echo done-1b", /done-1b/);
      check("the open file follows changes made in Linux", await waitFor(() => viewerLines().join("|") === "print(6*7)|print(1)"), JSON.stringify(viewerLines()));
      stubClipboard();
      $("viewer-copy").click(); await sleep(200);
      check("Copy puts the file's text on the clipboard and says so", copied.at(-1) === "print(6*7)\nprint(1)\n" && /Copied 20 characters/.test($("st-note").textContent), `${JSON.stringify(copied.at(-1))}; ${$("st-note").textContent}`);
      await shellRun("mv src/main.py src/moved.py && echo done-1c", /done-1c/);
      check("when the open file goes away the viewer says so", await waitFor(() => /no longer there/.test($("viewer-text").textContent)) && !visible("viewer-copy"), $("viewer-text").textContent);
      await sleep(2600); // long enough for the marks of the files made at the start to have faded
      await shellRun("mv src/moved.py src/main.py && printf 'print(6*7)\\n' > src/main.py && echo done-1d", /done-1d/);
      await sleep(900);
      $("viewer-back").click();
      check("Back returns to the list", !visible("viewer") && visible("tree-wrap"));
      check("a file that just changed is marked in the list", $("tree").querySelector('.row[data-path="/src/main.py"]')?.classList.contains("fresh") && $("tree").querySelector('.row[data-path="/src"]')?.classList.contains("fresh") && !$("tree").querySelector('.row[data-path="/docs/README.md"]')?.classList.contains("fresh"));
      // The keyboard: one row takes Tab, the arrows move through the list and open and close folders
      const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      const focusedPath = () => document.activeElement?.dataset?.path;
      check("the list has one Tab stop", $("tree").querySelectorAll('.row[tabindex="0"]').length === 1);
      $("tree").querySelector('.row[data-path="/docs"]').focus();
      key("ArrowDown"); const down = focusedPath(); key("ArrowDown"); key("ArrowDown"); const further = focusedPath(); key("ArrowUp");
      check("arrow keys move through the list", down === "/docs/README.md" && further === "/src/main.py" && focusedPath() === "/src", `${down}, ${further}, ${focusedPath()}`);
      key("ArrowLeft"); await sleep(50);
      check("Left closes a folder and keeps the focus on it", rows().join(" ") === "docs/ README.md src/" && focusedPath() === "/src", `${rows().join(" ")}; focus ${focusedPath()}`);
      key("ArrowRight"); await sleep(50);
      check("Right opens it again", rows().join(" ") === "docs/ README.md src/ main.py" && focusedPath() === "/src", rows().join(" "));
      [...$("tree").querySelectorAll(".row")].find((r) => r.dataset.path === "/src").click(); await sleep(100);
      check("clicking a folder collapses it", rows().join(" ") === "docs/ README.md src/", rows().join(" "));
      // Upload: a text file and an image
      const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
      await app.upload([new File(["uploaded text\n"], "upload.txt"), new File([png], "dot.png")]);
      await sleep(1500);
      check("uploaded files appear in the list", rows().includes("upload.txt") && rows().includes("dot.png"), rows().join(" "));
      check("uploaded files are visible to Linux", Number.isFinite(await shellRun("cat upload.txt; wc -c < dot.png", new RegExp(`uploaded text[\\s\\S]*\\b${png.length}\\b`))), out.shell.slice(-120).trim());
      await app.openFile("/dot.png"); await sleep(300);
      check("an image is previewed", visible("viewer-image") && $("viewer-img").naturalWidth === 1);
      app.closeViewer();
      // Download everything
      const archive = await app.machine.archive();
      const tar = new Uint8Array(await new Response(new Blob([archive]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
      const names = new TextDecoder("latin1").decode(tar);
      check("Download all gives a .tar.gz of the work folder", archive[0] === 0x1f && archive[1] === 0x8b && ["./src/main.py", "./docs/README.md", "./upload.txt", "./dot.png"].every((n) => names.includes(n)), `${archive.length} bytes`);
      // Changes made in Linux
      await shellRun("rm -r docs && mv upload.txt renamed.txt && ln -s src/main.py link && echo done-2", /done-2/);
      await sleep(900);
      check("deleting, renaming and linking in Linux update the list", rows().join(" ") === "src/ dot.png link → renamed.txt", rows().join(" "));
      check("what is saved matches", (await app.store.paths()).join(" ") === "/dot.png /link /renamed.txt /src /src/main.py", (await app.store.paths()).join(" "));
      await shellRun("rm -rf src dot.png link renamed.txt && echo done-3", /done-3/); await sleep(900);
      check("the folder is empty again", rows().length === 0 && (await app.store.paths()).length === 0);
    }

    else if (suite === "persist1") { // 1/2: write files, save the key, stop
      await app.started;
      check("the work folder starts empty", (await app.machine.exec("ls -A")) === "");
      await app.machine.exec("mkdir -p sub/deep && echo hello > sub/deep/a.txt && chmod 755 sub/deep/a.txt && ln -s sub/deep/a.txt link && echo keep > b.txt && echo temp > gone.txt && rm gone.txt && mv b.txt c.txt");
      await sleep(1200);
      check("changes are saved as they happen", (await app.store.paths()).join(" ") === "/c.txt /link /sub /sub/deep /sub/deep/a.txt", (await app.store.paths()).join(" "));
      $("remember").checked = true;
      await app.begin("selftest-saved-key");
      check("starting with the box checked saves the key", app.savedKey.get() === "selftest-saved-key" && !visible("gate"));
    }

    else if (suite === "persist2") { // 2/2: after reopening, the key is prefilled and the files are back
      await app.started; await sleep(500);
      check("the key screen is shown again", visible("gate"));
      check("the saved key is prefilled, masked, with the box checked", $("key").value === "selftest-saved-key" && $("key").type === "password" && $("remember").checked, $("msg").textContent);
      $("key-form").requestSubmit(); await sleep(1500);
      check("pressing Start continues with the saved key", !visible("gate") && app.savedKey.get() === "selftest-saved-key");
      const listing = (await app.machine.exec("cat sub/deep/a.txt; readlink link; cat link; stat -c %a sub/deep/a.txt; cat c.txt; ls -A | tr '\\n' ' '")).replace(/\n/g, " | ");
      check("files, links and permissions are restored", listing === "hello | sub/deep/a.txt | hello | 755 | keep | c.txt link sub", listing);
      check("the list shows them", rows().join(" ") === "sub/ deep/ a.txt c.txt link →", rows().join(" "));
    }

    else if (suite === "reset") { // removing saved data: Clear (it reloads, so the stage is kept in sessionStorage), and how a saved key goes
      await app.started; await sleep(500);
      const stage = Number(sessionStorage.getItem("stage") ?? 0);
      const log = JSON.parse(sessionStorage.getItem("checks") ?? "[]");
      const keep = (name, ok, detail = "") => { log.push({ name, ok: !!ok, detail: String(detail) }); sessionStorage.setItem("checks", JSON.stringify(log)); };
      sessionStorage.setItem("stage", String(stage + 1));
      if (stage === 0) {
        keep("there are saved files and a saved key to remove", (await app.store.paths()).length > 0 && app.savedKey.get() !== "");
        $("key-form").requestSubmit(); await sleep(1500);
        $("wipe").click(); await sleep(100);
        keep("Clear files asks for a second press, in words", $("wipe").classList.contains("armed") && $("wipe").textContent === "Delete all files?" && getComputedStyle($("wipe").querySelector(".label")).position === "static" && (await app.store.paths()).length > 0, $("wipe").textContent);
        $("wipe").click(); return; // reloads
      }
      if (stage === 1) {
        keep("Clear files empties the work folder", (await app.store.paths()).length === 0 && (await app.machine.exec("ls -A")) === "");
        keep("the key is still saved", app.savedKey.get() !== "" && $("key").value !== "");
        $("remember").checked = false; $("key-form").requestSubmit(); await sleep(1500);
        keep("starting with the box unchecked discards the saved key", app.savedKey.get() === "" && !visible("gate"));
      }
      checks.push(...log);
      sessionStorage.clear();
    }

    else if (suite === "pause") { // pausing Pi while the tab is hidden (run with ?pauseAfter=600)
      check("Pi is ready", Number.isFinite(await ready()));
      await start(); await sleep(1500);
      const hide = (hidden) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden }); document.dispatchEvent(new Event("visibilitychange")); };
      const echoes = async (ch) => { const from = out.agent.length; app.agent.write(ch); return Number.isFinite(await until("agent", new RegExp(ch), 2500, from)); };
      check("a key is echoed while visible", await echoes("q"));
      app.agent.write("\x7f"); await sleep(16000); // idle long enough to count as idle
      hide(true); await sleep(2500);
      check("hidden and idle: Pi is paused", app.status.paused && $("st-state").dataset.state === "paused", $("st-state-text").textContent);
      check("paused: keys are not processed", !(await echoes("w")));
      hide(false); await sleep(300);
      check("visible again: it resumes and catches up", !app.status.paused && Number.isFinite(await until("agent", /w/, 5000, out.agent.length - 200)) && $("st-state").dataset.state === "ready");
      app.agent.write("\x7f"); await sleep(300);
      // Not while working: a request in flight keeps it running
      app.agent.write("say pong"); await sleep(300); app.agent.write("\r"); await sleep(2500);
      hide(true); await sleep(3000);
      check("hidden while a reply is streaming: not paused", !app.status.paused);
      check("the reply completes in the background", Number.isFinite(await untilReply(0, 60000)));
      hide(false); await sleep(500);
      // Nor while a command runs: no request is in flight then, but Pi keeps drawing its progress line
      const seen = replyId();
      app.agent.write("mock-tool: sleep 12; echo done > slept.txt"); await sleep(300); app.agent.write("\r"); await sleep(4000);
      hide(true);
      let pausedMeanwhile = false;
      for (const t = performance.now(); performance.now() - t < 90000 && replyId() <= seen; await sleep(100)) pausedMeanwhile ||= app.status.paused;
      const slept = await app.machine.exec("cat slept.txt 2>&1");
      check("hidden while a command runs: not paused, and the work finishes", !pausedMeanwhile && replyId() > seen && slept === "done", `paused ${pausedMeanwhile}, file "${slept}"`);
      await app.machine.exec("rm -f slept.txt");
      hide(false);
    }

    else if (suite === "perf") { // measurements, not checks
      const toInput = await ready();
      check("Pi reaches its input screen", Number.isFinite(toInput));
      timings.pageOpenToInput = performance.now();
      await start(); await sleep(2500);
      const echo = [];
      for (const ch of "qwxyz") { const from = out.agent.length; const t = performance.now(); app.agent.write(ch); const d = await until("agent", new RegExp(ch), 5000, from); if (Number.isFinite(d)) echo.push(performance.now() - t); await sleep(400); }
      echo.sort((a, b) => a - b); timings.keyEcho = echo[echo.length >> 1];
      let lastReply = 0;
      for (const round of [1, 2]) {
        const calls = app.bridgeLog.length;
        app.agent.write(round === 1 ? " say pong" : "say pong again"); await sleep(300);
        const sent = performance.now(); app.agent.write("\r");
        while (app.bridgeLog.length === calls && performance.now() - sent < 60000) await sleep(20);
        timings[`enterToApi${round}`] = app.bridgeLog.length > calls ? app.bridgeLog[calls].at - sent : NaN;
        if (app.TEST.mock) { // the mock numbers each reply with the length of the conversation; wait for one newer than the last round's
          timings[`enterToFirstText${round}`] = Number.isFinite(await untilReply(lastReply, 60000, /r(\d+)w\d/g)) ? performance.now() - sent : NaN;
          timings[`enterToReplyEnd${round}`] = NaN;
          if (Number.isFinite(await untilReply(lastReply, 120000))) { timings[`enterToReplyEnd${round}`] = performance.now() - sent; lastReply = replyId(); }
        } else await untilScreen("agent", REJECTED, 30000);
        await sleep(1500);
      }
      timings.diskInflatedMB = (await app.machine.stats()).disk.bytesInflated / 1048576;
    }

    else check(`unknown suite "${suite}"`, false);
  } catch (err) {
    check("the suite ran to the end", false, err?.stack ?? err);
  }

  const nav = performance.getEntriesByType("navigation")[0];
  const load = { ...Object.fromEntries(performance.getEntriesByType("paint").map((e) => [e.name, e.startTime])), domInteractive: nav?.domInteractive, ...app.timeline };
  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? Math.round(v) : v]));
  $("selftest-out").textContent = JSON.stringify({ suite, mode: app.machine?.mode, start: app.machine?.info.start, checks, timings: round(timings), load: round(load) });
  document.documentElement.dataset.selftest = "done";
}
