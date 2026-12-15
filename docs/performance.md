# Performance

Measured 2026-12-07 on an Apple M4 Pro with Chrome 158 (headless, page opened from `file://`) and Node 24,
Claude Code 2.1.337, against the built-in mock API. "First commit" is b64ead5. "Cold" is the current page without the
saved machine (`SNAPSHOT=0`, or `?start=cold`). In the tables on idle CPU and on a session, "Before" is cc2053f, the
last commit with the garbage collection timer on, and "Interpreter" is 9fd5f1d, the last commit that ran Claude Code
without its JIT and with a concurrent garbage collector. These tables were taken with unkernel 0.3.0-261202; what the
version in use now (0.3.0-261211) changes is in a section of its own below.

## Results

| Page load (seconds after navigation starts) | First commit | Cold | Now |
| --- | --- | --- | --- |
| First paint (the key screen, which fades in) | 0.09 | 0.15 | 0.13 |
| Saved machine handed to the worker | | | 0.31 |
| File read to the end | | 0.79 | 0.88 |
| Embedded data unpacked | 1.9 | 0.94 | 1.01 |
| Machine ready | 2.1 | 1.15 | 1.14 |
| Claude Code ready for input | 8.2 | 7.0 | 1.15 |

| Memory of the browser (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| All processes | 3200-3300 | 2070 | 1850-1885 |
| Largest process | 2250-2290 | 1315 | 1120-1145 |

| Size of the HTML (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| | 260 | 271 | 364 |

| Host CPU while nothing happens (% of one core) | Before | Now |
| --- | --- | --- |
| Claude Code idle at its prompt | 12-16 | 2.2 |
| The same after a reply | 12-16 | 1.3 |
| The same with the tab hidden (paused) | 0.3 | 0.2 |
| Claude Code waiting for a reply, its spinner turning | | 30 |

| A session | Before | Interpreter | Now |
| --- | --- | --- | --- |
| A key appears on screen after | 88 ms | 66 ms | 65 ms |
| Enter to request sent, first prompt / later prompts | 2.2 s / 0.5 s | 1.5 s / 0.32 s | 1.6 s / 0.36 s |
| Enter to first text of the reply, first / later | 3.2 s / 1.4 s | 2.2 s / 1.05 s | 2.3 s / 1.1 s |
| A command run by the Bash tool, 30 in a row: average / longest | | 2.0 s / 8.3 s | 1.0 s / 1.4 s |

| Starting a program in the guest (ms per start) | With ASLR | Now |
| --- | --- | --- |
| `git --version` | 1.4 | 0.9 |
| `git status` | 1.7 | 0.9 |
| `bash -c true` | 5.4 | 2.5 |
| `bash -lc 'ls /usr/bin \| wc -l'` | 27.7 | 14.4 |

A work folder with 3000 files: listed 1.0 s and saved 1.3 s after the shell command that makes them starts; the
list draws 2000 rows at most.

## What changed

- **The machine is resumed, not started.** Starting Claude Code takes almost 6 s of guest CPU. So `npm run disk`
  starts the machine the way the page does, waits until Claude Code sits idle at its input screen and saves it with
  unkernel's snapshot (`src/snapshot.mjs`). The page restores that and takes over the running Claude Code. It costs
  70 MB packed (93 MB in the HTML). The snapshot is tied to its disk image by a build id; without a match, or with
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
  `kernel.randomize_va_space=0`; the page set it at boot until unkernel began to boot that way itself, in
  0.3.0-261207). unkernel finds the code it has translated
  by address, so with randomisation every `bash` and `git` was translated from nothing again. Starting a program now
  takes about half the time. Page load, a cold start and the session timings were the same with and without it,
  and so was a command run by Claude Code's Bash tool (see below). What is given up is one protection for programs
  inside the guest; the guest as a whole stays inside the browser's sandbox.
- **The Claude Code disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently
  gzipped chunks of 64 blocks; a chunk is inflated when the guest first reads it.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded, which frees 215 MB. The kernel and Alpine are inflated in the worker, not on the page.
- **Buffers that are done with are freed at once** (detached), not left to the garbage collector: the copy of the
  guest's memory that the restore works from is 310 MB.
- **Claude Code is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **Claude Code's garbage collector does not run concurrently** (`BUN_JSC_useConcurrentGC=0`). The guest has one
  CPU, so the collector's thread does not run beside the program but takes turns with it, and a collection dragged
  on for seconds. Of 30 commands run in a row with the Bash tool, 5 to 7 took over 2.5 s, and one took 8 s on a
  resumed machine. Collecting in one go, none takes over 2.5 s, and the 30 are done 5% sooner.
- **Of Claude Code's JIT, only the first tier is on** (`BUN_JSC_useDFGJIT=0`; before, `BUN_JSC_useJIT=0` turned all
  of it off). With the baseline tier a command run by the Bash tool takes 1.0 s on average instead of 1.6 s, and 30
  of them with their prompts and replies 147 s instead of 171 s. The price is 0.1 to 0.2 s on the first prompt of
  a session, 0.3 s on a cold start, and memory: 16 MB in the saved machine, about 50 MB in the browser after two
  prompts, about 100 MB in the guest after 30 commands. The optimising tiers stay off: they cost more to compile,
  and for the emulator to translate, than they give back (first prompt sent after 2.2 s, the 30 commands in 150 to
  154 s). While the collector was concurrent the JIT did not pay: the two together are what halve the time of a
  command.
- **The file list scales.** Counts are kept as files change instead of being recounted, deletions are one pass
  however many paths are gone, and at most 2000 rows are drawn.

## unkernel 0.3.0-261211 against 0.3.0-261202

Measured 2026-12-15 on the same computer with Chrome 159, the two versions in turns (each with a disk and a saved
machine built by it), three to eight runs of each. The host was busier than for the tables above, so compare the two
columns with each other, not with those tables.

| | 0.3.0-261202 | 0.3.0-261211 |
| --- | --- | --- |
| Starting a program: `git --version` / `bash -c true` / `bash -lc 'ls /usr/bin \| wc -l'` (ms) | 0.9 / 2.7 / 15.7 | 0.9 / 2.3 / 14.5 |
| A command run by the Bash tool, 30 in a row: average | 1.03-1.10 s | 0.98-1.02 s |
| The 30 commands with their prompts and replies | 149-151 s | 147-148 s |
| Cold start: Claude Code ready for input (median of 8 and of 6) | 6.2 s | 5.9 s |

The same within the spread of the runs: the page load (Claude Code ready for input 1.2 to 1.7 s after the page opens),
a key's echo (64 ms in the page), Enter to request sent on a resumed machine (in the page 1.82 s / 0.39 s against
1.77 s / 0.36 s, under Node 1.9 s / 0.38 s with both), idle CPU (2.2 to 2.5%, 1.1 to 1.4% after a reply, 0.1% paused)
and the size of the HTML and of the saved machine. The browser's memory at the end of a session varies from run to
run with Chrome 159, 1250 to 1810 MB in all processes and most runs near either end, with both versions.

Much of what unkernel gained between these versions comes from booting without address-space randomisation, which
this page did already. What is new for Claude Code is the emulator's larger data TLBs and more instructions
translated inline. unkernel's `main` has a larger change to its JIT that is not in a release yet (its authors
measured 8 to 20% fewer cycles for Bun programs, 3% for `claude --version`).

## Where the remaining time goes

Of the 1.15 s: the browser needs 0.88 s to read the 364 MB file to the end (the snapshot is being unpacked in the
worker meanwhile), decoding the disk takes 0.13 s and restoring the machine and taking over Claude Code 0.14 s.

A first prompt costs 1.2 to 1.5 s more than later ones. Half of that comes back after `/clear`: it is the work of
starting a conversation. The other half is done once per Claude Code process, but only a prompt sets it off, and
a snapshot taken after a prompt would carry that prompt in its history.

A command that Claude Code runs with its Bash tool takes about 1 s, from the request that is answered with the
command to the request that carries its result, and the whole turn, from Enter until Claude Code is idle again,
about 2.7 s of its CPU. The shell and the program it starts are 0.02 s of that, so faster program starts show in
commands that start many programs (scripts, builds, test runs), not in the turn around one command. The rest is
Claude Code's own JavaScript. A profile of it over 20 such turns (taken with the interpreter): 47% redraws the
screen (a change of state redraws most of the application, 0.25 to 0.45 s each time, two to four times a turn), 5%
writes the result to the terminal, and the other half is spread over handling the reply, building the next request
and bookkeeping, no part of it over 6%.

While Claude Code waits for a reply, its spinner keeps a fifth of the emulated CPU busy, which is 30% of a host
core. With its "Reduce motion" setting that is 5%; its screen then stands still while it waits.

A cold start is guest CPU: of its 5.8 s, the emulator spends 0.2 s translating code and the host 0.04 s on the
disk. The terminal path is not a factor either: a key echoed by `cat` comes back in 1.5 ms. The page's main thread
is busy for about 1.1 s in a whole session.

## Tried, without gain

- Claude Code settings and environment variables (renderer options, mouse and terminal title, GC markers,
  telemetry and feature switches, prompt suggestions, `--bare`): all within noise.
- Its classic renderer instead of the fullscreen one (`CLAUDE_CODE_NO_FLICKER=0`), and its "Reduce motion" setting:
  a command run by the Bash tool takes as long.
- Its JIT otherwise: compiling on the main thread (first prompt 0.3 s later), the baseline tier only for code 10
  or 40 times as hot, the JIT's helpers without compiling JavaScript: none better than the baseline tier as it is.
- Its garbage collector otherwise: larger heap growth factors (no difference over 30 commands); not generational,
  one marker thread (within noise on a start and two prompts). A longer timer interval instead of none
  (`BUN_GC_TIMER_INTERVAL=30000`): the same in a session, but a full collection of 3 s every minute or so while
  idle.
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
ROUNDS=6 ENV='{"BUN_JSC_useJIT":"0"}' npm run bench:tools    # 30 commands with another setting of Claude Code's engine
node scripts/e2e.mjs many    # a work folder with 3000 files
```

For a CPU profile of Claude Code's own JavaScript, give it `BUN_OPTIONS="--cpu-prof --cpu-prof-dir=/home/user/work"`
in its environment (`ENV` above, or `?env={...}` on the page): the `.cpuprofile` is written to the work folder when
Claude Code exits (`/exit`).
