# How Freehand is started in the guest: scripts/mkdisk.mjs installs this as ~/.local/bin/freehand, in front of the
# command of the same name in Freehand's own Python environment.
import os
import sys
import threading

# Freehand looks up its API key under the name its config gives (api_key_env). The guest never has the key: this is
# a placeholder, and the page's bridge puts the real key on each request.
os.environ.setdefault("UNKERNEL_CC_KEY", "set-in-the-page")


def warm():
    # Freehand loads the Anthropic library when the first prompt is sent, and in this guest that takes 12 s.
    # Loading it here, beside the start, has it done by the time a prompt is typed; and the saved machine the page
    # resumes is taken after this has finished (the file tells scripts/mkdisk.mjs), so a resumed session never waits.
    try:
        import anthropic  # noqa: F401
        import anthropic.types  # noqa: F401
    except Exception:
        pass
    try:
        open("/tmp/unkernel-cc-warm", "w").close()
    except OSError:
        pass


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
    if not refresh and not redraw:
        return
    try:
        from prompt_toolkit.application import Application
        setup, invalidate = Application.__init__, Application.invalidate

        def patient(self, *args, **options):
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
    import time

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
