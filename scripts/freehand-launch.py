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
    # once more for every piece of a reply that arrives. Its terminal library takes two numbers for this when the
    # screen is set up, and they are changed here:
    # - the time between refreshes when nothing asks for one (UNKERNEL_CC_REFRESH, seconds; 0 leaves Freehand's own; 5 here).
    #   What waits for it is small: a notice that goes away by itself stays that much longer.
    # - the least time between two redraws (UNKERNEL_CC_REDRAW, seconds; 0 for no limit, as Freehand has it; 0.2 here).
    #   Redraws that are asked for sooner are put together into one.
    def seconds(name, default):
        try:
            return max(float(os.environ.get(name, default)), 0.0)
        except ValueError:
            return float(default)

    refresh, redraw = seconds("UNKERNEL_CC_REFRESH", "5"), seconds("UNKERNEL_CC_REDRAW", "0.2")
    if not refresh and not redraw:
        return
    try:
        from prompt_toolkit.application import Application
        setup = Application.__init__

        def patient(self, *args, **options):
            given = options.get("refresh_interval")
            if refresh and given is not None and given < refresh:
                options["refresh_interval"] = refresh
            if redraw and not options.get("min_redraw_interval"):
                options["min_redraw_interval"] = redraw
            setup(self, *args, **options)

        Application.__init__ = patient
    except Exception:
        pass


if len(sys.argv) == 1:  # an interactive session; `freehand --version` and the like need neither
    calm()
    threading.Thread(target=warm, name="warm", daemon=True).start()

from freehand.cli import main  # noqa: E402

sys.exit(main())
