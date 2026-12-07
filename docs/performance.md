# Performance

Measured 2026-12-07 on an Apple M4 Pro with Chrome 158 (headless, page opened from `file://`) and Node 24,
Claude Code 2.1.337, against the built-in mock API. "First commit" is b64ead5. "Cold" is the current page without the
saved machine (`SNAPSHOT=0`, or `?start=cold`). "Before" in the tables on idle CPU and on a session is cc2053f, the
last commit with the garbage collection timer on.

## Results

| Page load (seconds after navigation starts) | First commit | Cold | Now |
| --- | --- | --- | --- |
| First paint (the key screen) | 0.09 | 0.08 | 0.09 |
| Saved machine handed to the worker | | | 0.30 |
| File read to the end | | 0.79 | 0.87 |
| Embedded data unpacked | 1.9 | 0.92 | 0.98 |
| Machine ready | 2.1 | 1.13 | 1.10 |
| Claude Code ready for input | 8.2 | 6.7 | 1.1 |

| Memory of the browser (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| All processes | 3200-3300 | 1975-1990 | 1740-1745 |
| Largest process | 2250-2290 | 1245-1250 | 1035-1040 |

| Size of the HTML (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| | 260 | 271 | 361 |

| Host CPU while nothing happens (% of one core) | Before | Now |
| --- | --- | --- |
| Claude Code idle at its prompt | 12-16 | 2.8 |
| The same after a reply | 12-16 | 1.5 |
| The same with the tab hidden (paused) | 0.3 | 0.2 |

| A session | Before | Now |
| --- | --- | --- |
| A key appears on screen after | 88 ms | 66 ms |
| Enter to request sent, first prompt / later prompts | 2.2 s / 0.5 s | 1.5 s / 0.32 s |
| Enter to first text of the reply, first / later | 3.2 s / 1.4 s | 2.2 s / 1.05 s |

| Starting a program in the guest (ms per start) | With ASLR | Now |
| --- | --- | --- |
| `git --version` | 1.4 | 0.9 |
| `git status` | 1.7 | 0.9 |
| `bash -c true` | 5.4 | 2.5 |
| `bash -lc 'ls /usr/bin \| wc -l'` | 27.7 | 14.4 |

A work folder with 3000 files: listed 1.0 s and saved 1.3 s after the shell command that makes them starts; the
list draws 2000 rows at most.

## What changed

- **The machine is resumed, not started.** Starting Claude Code takes about 5.5 s of guest CPU. So `npm run disk`
  starts the machine the way the page does, waits until Claude Code sits idle at its input screen and saves it with
  unkernel's snapshot (`src/snapshot.mjs`). The page restores that and takes over the running Claude Code. It costs
  68 MB packed (90 MB in the HTML). The snapshot is tied to its disk image by a build id; without a match, or with
  any switch that changes the setup, the page boots as before.
  - The saved state is stored in gzipped segments of 16 MB and inflated one at a time. Inflating all 290 MB through
    one stream left Chrome holding about 350 MB more for the rest of the session.
  - The guest's file cache is not saved, so a resumed session reads only 35 MB of the disk (158 MB cold).
  - The snapshot is taken 15 s after the input screen appears, once Claude Code has stopped using CPU. Work it does
    in that time (a cold start idles at 8% of a core for its first 20 s) is then not repeated in every session.
  - Each restore gets fresh kernel randomness, and Claude Code reports the current date, not the snapshot's.
  - A restored Claude Code is told it was first started now (`firstStartTime` in its config). With the build's date
    it took itself for a long-time user an hour after the build, and showed a dialog after the first reply of every
    session that held back the next prompt. `clockAhead` in the tests resumes with the clock set ahead to check this.
- **Restoring starts while the page is still loading** (`src/early.mjs`). The browser reads the file front to back,
  and the Claude Code disk is two thirds of it. The snapshot is placed before the disk, and a small script right
  after it starts the worker and hands the snapshot over; unpacking it (0.4 s) then runs alongside the reading of
  the disk. This takes 0.3 s off the load, although reading the file itself gets 0.08 s slower.
- **The garbage collection timer of Claude Code's runtime is off** (`BUN_GC_TIMER_DISABLE=1`). Bun asks for a
  collection every second while the heap changes; at an idle prompt that ended in a full collection about every
  12 s, each 0.5 to 1.5 s of emulated CPU, and in several during startup. Collections still run when enough has
  been allocated. Without the timer a cold start takes 5.4 s instead of 6.6 s, a key echoes in 66 ms instead of
  88, the first prompt is sent after 1.5 s instead of 2.2 s, and idle CPU is a fifth. Memory over 24 turns is the
  same (peak 329 MB against 339 MB in the guest).
- **A program in the guest gets the same addresses every time it starts** (no address-space randomisation,
  `kernel.randomize_va_space=0`, set at boot and carried by the snapshot). unkernel finds the code it has translated
  by address, so with randomisation every `bash` and `git` was translated from nothing again. Starting a program now
  takes about half the time. Page load, a cold start (5.5 s) and the session timings are the same as before, and so
  is a command run by Claude Code's Bash tool (see below). What is given up is one protection for programs inside
  the guest; the guest as a whole stays inside the browser's sandbox.
- **The Claude Code disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently
  gzipped chunks of 64 blocks; a chunk is inflated when the guest first reads it.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded, which frees 215 MB. The kernel and Alpine are inflated in the worker, not on the page.
- **Buffers that are done with are freed at once** (detached), not left to the garbage collector: the copy of the
  guest's memory that the restore works from is 290 MB.
- **Claude Code is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **Claude Code's own JIT stays off** (`BUN_JSC_useJIT=0`). On an emulated CPU the JIT makes every number worse:
  input screen after 6.3 s instead of 5.4 s, the first prompt sent after 2.2 s instead of 1.6 s, later ones after
  0.52 s instead of 0.34 s.
- **The file list scales.** Counts are kept as files change instead of being recounted, deletions are one pass
  however many paths are gone, and at most 2000 rows are drawn.

## Where the remaining time goes

Of the 1.1 s: the browser needs 0.87 s to read the 361 MB file to the end (the snapshot is being unpacked in the
worker meanwhile), decoding the disk takes 0.11 s and restoring the machine and taking over Claude Code 0.12 s.

A first prompt costs 1.2 to 1.5 s more than later ones. Half of that comes back after `/clear`: it is the work of
starting a conversation. The other half is done once per Claude Code process, but only a prompt sets it off, and
a snapshot taken after a prompt would carry that prompt in its history.

A command that Claude Code runs with its Bash tool takes about 1.4 s, from the request that is answered with the
command to the request that carries its result (single runs between 0.9 and 3.7 s; the median was 1.5 s with
address-space randomisation). Claude Code's own process is busy for all of that time; the shell and the program it
starts are a few hundredths of a second of it. So faster program starts show in commands that start many programs
(scripts, builds, test runs), not in the turn around a single command.

A cold start is guest CPU: of its 5.5 s, the emulator spends 0.2 s translating code and the host 0.04 s on the
disk. The terminal path is not a factor either: a key echoed by `cat` comes back in 1.5 ms. The page's main thread
is busy for about 1.1 s in a whole session.

## Tried, without gain

- Claude Code settings and environment variables (renderer options, mouse and terminal title, GC markers,
  telemetry and feature switches, prompt suggestions, `--bare`): all within noise.
- Tiers of Claude Code's JavaScript engine (regular expression JIT only, baseline JIT only, compiling on the main
  thread): the same or slower to start.
- Its garbage collector, with the timer off: not concurrent, not generational, one marker thread. All within noise.
  A longer timer interval instead of none (`BUN_GC_TIMER_INTERVAL=30000`): the same in a session, but a full
  collection of 3 s every minute or so while idle.
- unkernel's own JIT off: about nine times slower.
- More guest memory, the work folder on the guest's disk instead of 9p, read-ahead on the disk, batching the
  bridge's writes: no difference (read-ahead only cost memory).
- Keeping the guest's file cache in the snapshot: 21 MB more packed for 0.5 s on the first prompt only.

## Reproduce

```sh
npm run bench:page       # page load, memory and session timings in headless Chrome
QUERY=start=cold npm run bench:page    # the same without the saved machine
QUERY=early=0 npm run bench:page       # the same without starting the worker while the page loads
npm run bench            # session timings under Node (COLD=1: without the saved machine)
npm run bench:startup    # disk reads and the terminal path during a cold start
npm run bench:idle       # idle CPU, including the paused state (COLD=1: after a boot)
npm run bench:tools      # starting programs, and commands run by Claude Code's Bash tool (ASLR=1: randomisation on)
node scripts/e2e.mjs many    # a work folder with 3000 files
```
