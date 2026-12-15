# Performance

Measured 2026-12-16 on an Apple M4 Pro with Chrome 159 (headless, page opened from `file://`) and Node 24, with
Freehand 0.1.5 and unkernel 0.3.0-261211, against the built-in mock API. The column "Claude Code" is the page as it
was before it moved to Freehand (Claude Code 2.1.337, commit 314b4bf), measured on the same computer a day earlier.
"Cold" is the page without the saved machine (`SNAPSHOT=0`, or `?start=cold`).

## Results

| | Claude Code | Freehand |
| --- | --- | --- |
| Size of the HTML | 364 MB | 119 MB |
| The disk: content / packed | 420 / 192 MB | 169 / 45 MB |
| The saved machine, packed | 70 MB | 33 MB |
| First paint (the key screen, which fades in) | 0.13-0.30 s | 0.13-0.14 s |
| Page open to ready for input | 1.2-1.7 s | 0.62-0.69 s |
| A key appears on screen after | 64 ms | 64-86 ms |
| Enter to request sent, first prompt / later prompts | 1.8 s / 0.39 s | 0.51 s / 0.35-0.42 s |
| Enter to first text of the reply, first / later | 2.5 s / 1.1 s | 2.4 s / 0.8-1.1 s |
| A command run by the bash tool, 30 in a row: average / longest | 1.0 s / 1.4-1.8 s | 0.36 s / 0.47 s |
| The 30 commands with their prompts and replies | 147-151 s | 125 s |
| Cold: ready for input | 5.9-6.2 s | 6.1-6.7 s |
| Host CPU, idle at the prompt / after a reply (% of one core) | 2.2-2.5 / 1.1-1.4 | 5.1-5.3 / 3.7-4.3 |
| Host CPU with the tab hidden (paused) | 0.1 | 0.2 |
| Memory of the browser, all processes | 1250-1810 MB | 1500-1515 MB |
| Memory in use in the guest after a few prompts | about 330 MB | about 110 MB |

Freehand shows a reply a paragraph at a time, so "first text" is its first paragraph (the mock sends one every
0.3 s); Claude Code showed words as they came.

Starting a program in the guest (the same for both, it is unkernel's work): `git --version` 0.9 ms, `bash -c true`
2.3 ms, `bash -lc 'ls /usr/bin | wc -l'` 13 to 15 ms.

A work folder with 3000 files: listed 1.0 s and saved 1.3 s after the shell command that makes them starts; the
list draws 2000 rows at most.

## What makes it so

- **The machine is resumed, not started.** `npm run disk` starts the machine the way the page does, waits until
  Freehand sits idle at its input screen and saves it with unkernel's snapshot (`src/snapshot.mjs`). The page
  restores that and takes over the running Freehand. The snapshot is tied to its disk image by a build id; without
  a match, or with any switch that changes the setup, the page boots as before.
  - The saved state is stored in gzipped segments of 16 MB and inflated one at a time.
  - The guest's file cache is not saved, so a resumed session reads only 13 MB of the disk (89 MB cold).
  - Each restore gets fresh kernel randomness.
- **Freehand's libraries are loaded before the snapshot is taken** (`scripts/freehand-launch.py`). Freehand loads
  the Anthropic library when the first prompt is sent, and in the guest `import anthropic` takes 12 s (it defines
  hundreds of data classes). The launcher loads it on a thread of its own beside the start and leaves a file when
  it is done; the snapshot waits for that file. A first prompt is then sent after 0.5 s. Without this it took 22 s:
  Freehand kept drawing its "thinking" line meanwhile, and the guest has one CPU for both.
  After a cold start the loading ends about 9 s after the input screen appears; a prompt entered before that waits.
- **Freehand redraws its screen less often** (the same launcher). Drawing the screen takes about 35 ms of the
  guest's CPU, and Freehand draws it every 0.12 s also when nothing has changed, and 30 times a second while the
  model works. Its terminal library (prompt_toolkit) takes two numbers for this when the screen is set up, and the
  launcher changes them:
  - the refresh when nothing asks for one, every 5 s instead of every 0.12 s (`UNKERNEL_CC_REFRESH`). Idle at the
    prompt the host's CPU is at 5% of a core instead of 38 to 42%. What waits for the refresh is small: a notice
    that goes away by itself stays up to that much longer.
  - at least 0.2 s between two redraws (`UNKERNEL_CC_REDRAW`). The mock's reply, 7.5 s long, then arrives in
    8.7 to 9.1 s instead of 12.2 s: without the limit Freehand redrew for every piece of the reply and fell
    behind in reading it.
- **Restoring starts while the page is still loading** (`src/early.mjs`). The browser reads the file front to back,
  and the disk is half of it. The snapshot is placed before the disk, and a small script right after it starts the
  worker and hands the snapshot over; unpacking it then runs alongside the reading of the disk.
- **A program in the guest gets the same addresses every time it starts** (no address-space randomisation;
  unkernel boots that way since 0.3.0-261207). unkernel finds the code it has translated by address, so with
  randomisation every `bash` and `git` was translated from nothing again.
- **The disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently gzipped chunks
  of 64 blocks; a chunk is inflated when the guest first reads it.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded. The kernel and Alpine are inflated in the worker, not on the page.
- **Buffers that are done with are freed at once** (detached), not left to the garbage collector: the copy of the
  guest's memory that the restore works from is over 200 MB.
- **Freehand is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **The file list scales.** Counts are kept as files change instead of being recounted, deletions are one pass
  however many paths are gone, and at most 2000 rows are drawn.

## Where the remaining time goes

Of the 0.65 s to the input screen: the browser has read the 119 MB file after 0.35 s (the snapshot is being
unpacked in the worker meanwhile), the parts are unpacked after 0.43 s, the machine is restored after 0.6 s, and
taking over Freehand and playing its screen into the terminal takes the rest.

A command that Freehand runs with its bash tool takes 0.28 s at the start of a conversation and 0.4 s after 30 of
them: the time grows with the conversation.

While a reply streams, the host is at 50% of a core, and a reply the API sends in 7.5 s is on screen 10 to 11 s
after Enter. Freehand's own redraws are a part of that (above); the rest is reading the stream and drawing each
paragraph as Markdown.

Idle, the 5% of a core are Freehand's refresh every 5 s and its timers (one thread wakes ten times a second to see
whether the model is working). With a refresh every 10 s it is 3%.

A cold start is guest CPU: 3.5 s for Freehand to draw its input screen when it starts alone, 6 s with the libraries
loading beside it, and about 15 s until those are loaded.

## Tried, without gain

- A refresh every 2 s: 5.8 to 7.0% of a core when idle. Every 10 s: 3.0 to 3.2%, but notices stay too long.
- At least 0.1 s between redraws: the reply arrives in 9.4 to 9.6 s. At least 0.35 s: 8.4 to 8.8 s, but a key
  shows later (94 ms against 79).
- Loading the Anthropic library before Freehand starts, not beside it: the same for a resumed session, but a cold
  start shows its input screen after 13.5 s instead of 6 s.
- From the time this page ran Claude Code, and not measured again: more guest memory, the work folder on the
  guest's disk instead of 9p, read-ahead on the disk and batching the bridge's writes made no difference; unkernel's
  own JIT off was about nine times slower.

## Before: Claude Code

Up to commit 314b4bf the page ran Claude Code, and this file described what was tuned for it: its garbage
collection timer and concurrent collector off, only the first tier of its JIT, a start date reset after a restore,
and a comparison of two unkernel versions. `git show 314b4bf:docs/performance.md` has it.

## Reproduce

```sh
npm run bench:page       # page load, memory and session timings in headless Chrome
QUERY=start=cold npm run bench:page    # the same without the saved machine
QUERY=early=0 npm run bench:page       # the same without starting the worker while the page loads
npm run bench            # session timings under Node (COLD=1: without the saved machine)
npm run bench:startup    # disk reads and the terminal path during a cold start
npm run bench:idle       # host CPU: idle, while a reply streams, paused (COLD=1: after a boot)
ROUNDS=6 npm run bench:tools    # starting programs, and 30 commands run by Freehand's bash tool
COLD=1 npm run bench -- label '{"UNKERNEL_CC_REDRAW":"0"}'    # a session with another setting of the launcher
ENV='{"UNKERNEL_CC_REFRESH":"0"}' npm run bench:idle          # idle CPU with Freehand's own refresh
node scripts/e2e.mjs many    # a work folder with 3000 files
```
