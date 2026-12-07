# Performance

Measured 2026-12-06 and 2026-12-07 on an Apple M4 Pro with Chrome 158 (headless, page opened from `file://`) and
Node 24, Claude Code 2.1.337, against the built-in mock API. "First commit" is b64ead5. "Cold" is the current page
without the saved machine (`SNAPSHOT=0`, or `?start=cold`).

## Results

| Page load (seconds after navigation starts) | First commit | Cold | Now |
| --- | --- | --- | --- |
| First paint (the key screen) | 0.09 | 0.08 | 0.09 |
| Embedded data unpacked | 1.9 | 0.7 | 0.9 |
| Machine ready | 2.1 | 0.9 | 1.4 |
| Claude Code ready for input | 8.2 | 7.3 | 1.4 |

| Memory of the browser (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| All processes | 3200-3300 | 1990 | 1780-1790 |
| Largest process | 2250-2290 | 1250 | 1070-1080 |

| Size of the HTML (MB) | First commit | Cold | Now |
| --- | --- | --- | --- |
| | 260 | 271 | 360 |

| Host CPU while nothing happens (% of one core) | |
| --- | --- |
| Claude Code idle at its prompt | 12-16 |
| The same with the tab hidden (paused) | 0.3 |

| A session | |
| --- | --- |
| A key appears on screen after | 88 ms |
| Enter to request sent, first prompt / later prompts | 2.2 s / 0.5 s |
| Enter to first text of the reply, first / later | 3.2 s / 1.4 s |

## What changed

- **The machine is resumed, not started.** Starting Claude Code takes about 6.5 s of guest CPU, and no setting
  shortens it (below). So `npm run disk` starts the machine the way the page does, waits for Claude Code's input
  screen and saves it with unkernel's snapshot (`src/snapshot.mjs`). The page restores that in 0.45 s and takes over
  the running Claude Code. It costs 66 MB packed (88 MB in the HTML). The snapshot is tied to its disk image by a
  build id; without a match, or with any switch that changes the setup, the page boots as before.
  - The saved state is stored in gzipped segments of 16 MB and inflated one at a time. Inflating all 290 MB through
    one stream left Chrome holding about 350 MB more for the rest of the session.
  - The guest's file cache is not saved, so a resumed session reads only 49 MB of the disk (158 MB cold).
  - Each restore gets fresh kernel randomness, and Claude Code reports the current date, not the snapshot's.
- **The Claude Code disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently
  gzipped chunks of 64 blocks; a chunk is inflated when the guest first reads it.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded, which frees 215 MB.
- **Claude Code is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **Claude Code's own JIT stays off** (`BUN_JSC_useJIT=0`). On an emulated CPU the JIT made every number worse:
  input screen +0.7 s, key echo 123 ms instead of 90, later prompts sent after 1.1 s instead of 0.5 s.

## Where the remaining time goes

Of the 1.4 s: the browser needs 0.8 s to parse the 360 MB file before any script runs, decoding the embedded data
takes 0.15 s and restoring the machine 0.45 s.

A cold start is guest CPU: of its 6.6 s, the emulator spends 0.19 s translating code and the host 0.04 s on the
disk. The terminal path is not a factor either: a key echoed by `cat` comes back in 1.4 ms. The page's main thread is busy for about 1 s in a whole session.

## Tried, without gain

- Claude Code settings and environment variables (renderer options, mouse and terminal title, GC markers,
  telemetry and feature switches, prompt suggestions, `--bare`): all within noise.
- Tiers of Claude Code's JavaScript engine (regular expression JIT only, baseline JIT only, compiling on the main
  thread) and its garbage collector (not concurrent, not generational): the same or slower to start.
- unkernel's own JIT off: about nine times slower.
- More guest memory, the work folder on the guest's disk instead of 9p, read-ahead on the disk, batching the
  bridge's writes: no difference (read-ahead only cost memory).
- Keeping the guest's file cache in the snapshot: 21 MB more packed for 0.5 s on the first prompt only.

## Reproduce

```sh
npm run bench:page       # page load, memory and session timings in headless Chrome
QUERY=start=cold npm run bench:page    # the same without the saved machine
npm run bench            # session timings under Node (COLD=1: without the saved machine)
npm run bench:startup    # disk reads and the terminal path during a cold start
npm run bench:idle       # idle CPU, including the paused state
```
