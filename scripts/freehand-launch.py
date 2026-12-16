# How Freehand is started in the guest: scripts/mkdisk.mjs installs this as ~/.local/bin/freehand, in front of the
# command of the same name in Freehand's own Python environment.
import os
import sys
import threading
import time

# Freehand looks up its API key under the name its config gives (api_key_env). The guest never has the key: this is
# a placeholder, and the page's bridge puts the real key on each request.
os.environ.setdefault("UNKERNEL_CC_KEY", "set-in-the-page")


screen_set_up = threading.Event()  # Freehand has started and is about to draw its screen
applications = []  # what Freehand has made of prompt_toolkit's Application: its screen, and each of its dialogs
prepared = []  # what of the below took effect, in a word each; written to the file that ends the warm-up


def warm():
    # Freehand loads the Anthropic library when the first prompt is sent, and in this guest that takes 12 s.
    # Loading it here has it done by the time a prompt is typed; and the saved machine the page resumes is taken
    # after this has finished (the file tells scripts/mkdisk.mjs), so a resumed session never waits. It starts once
    # Freehand's screen is there: beside the start, the two took turns on the guest's one CPU and the screen came
    # after 6 s instead of 3.5 s (which is what Restart in the page, or a page without a saved machine, waits for).
    screen_set_up.wait(30)
    if os.environ.get("UNKERNEL_CC_KEYS") != "0":
        keys_looked_up()
    try:
        import anthropic  # noqa: F401
        import anthropic.types  # noqa: F401
        prepared.append("libraries")
        if os.environ.get("UNKERNEL_CC_REHEARSE", "1") != "0":
            rehearse(anthropic)
            prepared.append("reply")
    except Exception:
        pass
    try:
        with open("/tmp/unkernel-cc-warm", "w") as mark:
            mark.write(" ".join(prepared) + "\n")
    except OSError:
        pass


def rehearse(anthropic):
    # The library builds the checks for each kind of event when the first one arrives, which made the first reply
    # of a session over a second slower than the later ones. So one reply is read ahead of time, the way Freehand
    # reads them, from a server in this process that sends one of every kind: thinking, text and a tool call.
    # Nothing leaves the guest, and Freehand does not see any of it. UNKERNEL_CC_REHEARSE=0 leaves this out.
    import json
    from http.server import BaseHTTPRequestHandler, HTTPServer

    message = {"id": "msg_rehearsal", "type": "message", "role": "assistant", "model": "claude-opus-5-5", "content": [],
               "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}
    events = [
        {"type": "message_start", "message": message},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "**Plan**\n\nA step."}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "c2lnbg=="}},
        {"type": "content_block_stop", "index": 0},
        {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "A line.\n\n"}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "Another."}},
        {"type": "content_block_stop", "index": 1},
        {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "toolu_rehearsal", "name": "bash", "input": {}}},
        {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": "{\"command\": \"true\"}"}},
        {"type": "content_block_stop", "index": 2},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None}, "usage": {"output_tokens": 9}},
        {"type": "message_stop"},
    ]
    body = "".join("event: %s\ndata: %s\n\n" % (e["type"], json.dumps(e)) for e in events).encode()

    class Reply(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length") or 0))
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Reply)
    threading.Thread(target=server.handle_request, name="rehearsal", daemon=True).start()
    try:
        client = anthropic.Anthropic(
            api_key="rehearsal", base_url="http://127.0.0.1:%d" % server.server_port, max_retries=0, timeout=20,
            http_client=anthropic.DefaultHttpxClient(mounts={"all://127.0.0.1": None}))
        tools = [{"name": "bash", "description": "Run a command.",
                  "input_schema": {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]}}]
        with client.beta.messages.stream(model="claude-opus-5-5", max_tokens=64, tools=tools,
                                         messages=[{"role": "user", "content": "rehearsal"}]) as stream:
            for _ in stream:
                pass
            stream.get_final_message()
        client.close()
    finally:
        server.server_close()


def calm():
    # Drawing Freehand's screen takes about 35 ms of this guest's CPU, and Freehand draws it often: every 0.12 s also
    # when nothing has changed (a third of the CPU at an idle prompt), 30 times a second while the model works, and
    # once more for every piece of a reply that arrives. Its terminal library (prompt_toolkit) has two numbers for
    # this, and they are changed here:
    # - the time between refreshes when nothing asks for one (UNKERNEL_CC_REFRESH, seconds; 0 leaves Freehand's own; 5 here).
    #   What waits for it is small: a notice that goes away by itself stays that much longer.
    # - the least time between two redraws (UNKERNEL_CC_REDRAW, seconds; 0 for no limit, as Freehand has it; 0.3 here).
    #   It applies to the redraws that Freehand's other threads ask for (the one that moves the activity line, the
    #   one that receives the reply): those are put together into one. A key that is typed is drawn at once.
    def seconds(name, default):
        try:
            return max(float(os.environ.get(name, default)), 0.0)
        except ValueError:
            return float(default)

    refresh, redraw = seconds("UNKERNEL_CC_REFRESH", "5"), seconds("UNKERNEL_CC_REDRAW", "0.3")
    try:
        from prompt_toolkit.application import Application
        setup, invalidate = Application.__init__, Application.invalidate

        def patient(self, *args, **options):
            applications.append(self)
            screen_set_up.set()
            given = options.get("refresh_interval")
            if refresh and given is not None and given < refresh:
                options["refresh_interval"] = refresh
            setup(self, *args, **options)

        def unhurried(self):
            self.min_redraw_interval = None if threading.current_thread() is threading.main_thread() else redraw
            invalidate(self)

        Application.__init__ = patient
        if redraw:
            Application.invalidate = unhurried
        prepared.append("redraws")
    except Exception:
        pass
    if os.environ.get("UNKERNEL_CC_MOTION") != "1":
        still()
    if os.environ.get("UNKERNEL_CC_KEYS") != "0":
        indexed()


def still():
    # prompt_toolkit asks the terminal to report every movement of the mouse, and draws the screen again for each
    # report: with the mouse moving over Freehand, 40% of the guest's CPU. Neither it nor Freehand does anything
    # with a movement unless a button is held (which selects text), so only those are asked for: mode 1002 in place
    # of 1003. Clicks and the wheel are reported as before. UNKERNEL_CC_MOTION=1 leaves prompt_toolkit's own.
    try:
        from prompt_toolkit.output.vt100 import Vt100_Output

        def enable_mouse_support(self):
            self.write_raw("\x1b[?1000h\x1b[?1002h\x1b[?1015h\x1b[?1006h")

        def disable_mouse_support(self):
            self.write_raw("\x1b[?1000l\x1b[?1015l\x1b[?1006l\x1b[?1002l")

        Vt100_Output.enable_mouse_support = enable_mouse_support
        Vt100_Output.disable_mouse_support = disable_mouse_support
        prepared.append("mouse")
    except Exception:
        pass


def indexed():
    # prompt_toolkit finds what a key is bound to by going through every binding there is (some six hundred), and
    # keeps the answer for that key. So a key costs 20 ms more the first time it is typed, and text in a script
    # with many characters pays that again and again. Here the bindings are first sorted by the key they start
    # with, and only those that can match are gone through; the answer is the same. Both ways are tried on a set
    # of bindings first, and prompt_toolkit's own is kept if they differ (a later version may work another way).
    # UNKERNEL_CC_KEYS=0 leaves prompt_toolkit's own.
    try:
        from prompt_toolkit.key_binding.key_bindings import KeyBindings
        from prompt_toolkit.keys import Keys

        own_for, own_starting = KeyBindings.get_bindings_for_keys, KeyBindings.get_bindings_starting_with_keys
        any_key = Keys.Any

        def starting_with(self, first):
            # The bindings that begin with this key or with "any key", in the order they were added
            made = self.__dict__.get("_unkernel_cc_by_first")
            state = (self._version, len(self.bindings))
            if made is None or made[0] != state:
                named, anything = {}, []
                for at, binding in enumerate(self.bindings):
                    if binding.keys:
                        (anything if binding.keys[0] == any_key else named.setdefault(binding.keys[0], [])).append((at, binding))
                made = self._unkernel_cc_by_first = (state, named, anything)
            named, anything = made[1].get(first, ()), made[2]
            return [binding for _, binding in (sorted([*named, *anything]) if named and anything else named or anything)]

        def get_bindings_for_keys(self, keys):
            if not keys:
                return own_for(self, keys)

            def get():
                result = []
                for binding in starting_with(self, keys[0]):
                    if len(keys) == len(binding.keys):
                        wild = 0
                        for mine, typed in zip(binding.keys, keys):
                            if mine == any_key:
                                wild += 1
                            elif mine != typed:
                                break
                        else:
                            result.append((wild, binding))
                result.sort(key=lambda item: -item[0])  # as there: those with more "any key" in them last
                return [binding for _, binding in result]

            return self._get_bindings_for_keys_cache.get(keys, get)

        def get_bindings_starting_with_keys(self, keys):
            if not keys:
                return own_starting(self, keys)

            def get():
                return [binding for binding in starting_with(self, keys[0]) if len(keys) < len(binding.keys)
                        and all(mine == typed or mine == any_key for mine, typed in zip(binding.keys, keys))]

            return self._get_bindings_starting_with_keys_cache.get(keys, get)

        def answers(for_keys, starting):
            made = KeyBindings()
            bound = [("a",), ("b",), ("a", "b"), (any_key,), ("escape", any_key), ("c-x", "c-e"), ("a",), (any_key, "b"),
                     ("c-x", any_key, "a"), (any_key, any_key), ("escape", "a"), ("b", "a", "c"), ("c-x",), ("escape",)]
            for number, keys in enumerate(bound):
                made.add(*keys)(lambda event, number=number: number)
            asked = [(), ("a",), ("b",), ("z",), ("escape",), ("c-x",), ("a", "b"), ("z", "b"), ("escape", "a"),
                     ("escape", "z"), ("c-x", "c-e"), ("c-x", "z"), ("c-x", "z", "a"), ("b", "a"), ("b", "a", "c"), ("z", "z", "z")]
            first = [[binding.handler(None) for binding in method(made, keys)] for keys in asked for method in (for_keys, starting)]
            made.add("z")(lambda event: -1)  # a change has to be seen
            return first + [[binding.handler(None) for binding in method(made, keys)] for keys in asked for method in (for_keys, starting)]

        if answers(get_bindings_for_keys, get_bindings_starting_with_keys) == answers(own_for, own_starting):
            KeyBindings.get_bindings_for_keys = get_bindings_for_keys
            KeyBindings.get_bindings_starting_with_keys = get_bindings_starting_with_keys
            prepared.append("keys")
    except Exception:
        pass


def keys_looked_up():
    # The first key that is typed has prompt_toolkit put its bindings together (0.1 s), and each key is looked up
    # when it is first typed. Both are done here, ahead of the typing: the keys of a keyboard are looked up, on
    # Freehand's own thread and a few at a time, so that typing meanwhile is not held up. Nothing is typed by this.
    app = loop = None
    for _ in range(100):  # Freehand's screen was about to be set up when this began: wait until it runs
        app = next((made for made in reversed(applications) if getattr(made, "is_running", False)), None)
        loop = getattr(app, "loop", None)
        if loop is not None:
            break
        time.sleep(0.2)
    else:
        return
    try:
        from prompt_toolkit.keys import Keys
        left = [(chr(code),) for code in range(32, 127)] + [(key,) for key in Keys]
    except Exception:
        return
    done = threading.Event()

    def some():
        try:
            bindings = app.key_processor._bindings
            for _ in range(6):
                if not left:
                    prepared.append("lookups")
                    return done.set()
                keys = left.pop()
                bindings.get_bindings_for_keys(keys)
                bindings.get_bindings_starting_with_keys(keys)
            loop.call_later(0.01, some)
        except Exception:
            done.set()

    try:
        loop.call_soon_threadsafe(some)
        done.wait(60)
    except Exception:
        pass


if len(sys.argv) == 1:  # an interactive session; `freehand --version` and the like need neither
    calm()
    threading.Thread(target=warm, name="warm", daemon=True).start()

def profiled(run):
    # UNKERNEL_CC_PROFILE=<file>: where Freehand's time goes, by function. Every 10 ms a thread notes where each
    # other thread is, from the end of the warm-up until Freehand exits (/exit), and the counts are written to that
    # file as JSON: per thread, how often a function was the one running ("own") and how often it was running or
    # waiting for one it had called ("with"). A thread that waits (for input, a timer, the network) is counted
    # where it waits. See bench/profile.mjs.
    path = os.environ.get("UNKERNEL_CC_PROFILE")
    if not path:
        return run()
    import json

    counts = {}  # thread name -> {"samples": n, "own": {function: n}, "with": {function: n}}
    stop = threading.Event()

    def sample():
        me = threading.get_ident()
        while not os.path.exists("/tmp/unkernel-cc-warm") and not stop.is_set():
            time.sleep(0.1)
        while not stop.is_set():
            names = {t.ident: t.name for t in threading.enumerate()}
            for ident, frame in sys._current_frames().items():
                if ident == me:
                    continue
                entry = counts.setdefault(names.get(ident, str(ident)), {"samples": 0, "own": {}, "with": {}})
                entry["samples"] += 1
                seen, leaf = set(), True
                while frame is not None:
                    code = frame.f_code
                    key = "%s:%d %s" % ("/".join(code.co_filename.split("/")[-2:]), code.co_firstlineno, code.co_name)
                    if leaf:
                        entry["own"][key] = entry["own"].get(key, 0) + 1
                        leaf = False
                    if key not in seen:
                        seen.add(key)
                        entry["with"][key] = entry["with"].get(key, 0) + 1
                    frame = frame.f_back
            time.sleep(0.01)

    sampler = threading.Thread(target=sample, name="profile", daemon=True)
    sampler.start()
    try:
        return run()
    finally:
        stop.set()
        sampler.join(1)
        with open(path, "w") as out:
            json.dump(counts, out)


from freehand.cli import main  # noqa: E402

sys.exit(profiled(main))
