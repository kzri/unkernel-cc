# Performance

Measured 2026-12-06 on an Apple M4 Pro with Chrome 158 (headless, page opened from `file://`) and Node 24,
Claude Code 2.1.337, against the built-in mock API. "Before" is the first commit.

## Results

| Page load (seconds after navigation starts) | Before | Now |
| --- | --- | --- |
| First paint (the key screen) | 0.09 | 0.08 |
| Embedded data unpacked | 1.9 | 0.7 |
| Linux booted | 2.1 | 0.9 |
| Claude Code ready for input | 8.2 | 7.3 |

| Memory of the browser (MB) | Before | Now |
| --- | --- | --- |
| All processes | 3200–3300 | 1990 |
| Largest process | 2250–2290 | 1250 |

| Host CPU while nothing happens (% of one core) | |
| --- | --- |
| Claude Code idle at its prompt | 12–16 |
| The same with the tab hidden (paused) | 0.3 |

| A session | |
| --- | --- |
| A key appears on screen after | 88 ms |
| Enter to request sent, first prompt / later prompts | 1.9 s / 0.5 s |
| Enter to first text of the reply, first / later | 3.0 s / 1.4 s |

## What changed

- **The Claude Code disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently
  gzipped chunks of 64 blocks; a chunk is inflated when the guest first reads it. A session touches about 160 MB of
  the 419 MB disk, so the rest is never inflated and never held in memory.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded, which frees 215 MB.
- **Claude Code is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **Claude Code's own JIT stays off** (`BUN_JSC_useJIT=0`). On an emulated CPU the JIT made every number worse:
  input screen +0.7 s, key echo 123 ms instead of 90, later prompts sent after 1.1 s instead of 0.5 s.

## Where the remaining time goes

Starting Claude Code takes about 6.5 s of guest CPU on the emulated aarch64; the disk accounts for 0.04 s of it, and a
second start with everything cached takes just as long. The terminal path is not a factor either: a key echoed by
`cat` comes back in 1.4 ms. The page's main thread is busy for under 1 s in a whole session.

## Tried, without gain

- Claude Code settings and environment variables (renderer options, mouse and terminal title, GC markers,
  telemetry and feature switches, prompt suggestions, `--bare`): all within noise.
- unkernel's own JIT off: about nine times slower.
- More guest memory, the work folder on the guest's disk instead of 9p, read-ahead on the disk, batching the
  bridge's writes: no difference (read-ahead only cost memory).
- Not done: restoring a snapshot of a started machine. It would cut the 6.5 s, but adds about 160 MB to the file
  and gives every user the same random-number state.

## Reproduce

```sh
npm run bench:page       # page load, memory and session timings in headless Chrome
npm run bench            # session timings under Node
npm run bench:startup    # disk reads and the terminal path during startup
npm run bench:idle       # idle CPU, including the paused state
```
