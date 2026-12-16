# Performance

Measured 2026-12-16 on an Apple M4 Pro with Chrome 159 (headless, page opened from `file://`) and Node 24, with
Freehand 0.1.5 and unkernel 0.3.0-261211, against the built-in mock API. The column "Claude Code" is the page as it
was before it moved to Freehand (Claude Code 2.1.337, commit 314b4bf), measured on the same computer a day earlier.
"Cold" is the page without the saved machine (`SNAPSHOT=0`, or `?start=cold`).

The same build measures up to 20% apart from one hour to the next on this computer (a key typed before: 50 ms in
one run of the benchmark, 67 ms in another). Where two ways are compared below, they were measured in turns.

## Results

| | Claude Code | Freehand |
| --- | --- | --- |
| Size of the HTML | 364 MB | 113 MB |
| The disk: content / packed | 420 / 192 MB | 148 / 40 MB |
| The saved machine, packed | 70 MB | 33 MB |
| First paint (the key screen, which fades in) | 0.13-0.30 s | 0.13-0.14 s |
| Page open to ready for input | 1.2-1.7 s | 0.55-0.67 s |
| A key appears on screen after | 64 ms | 50-70 ms |
| The first key after the page is opened | | 76 ms |
| Twelve Japanese characters, entered at once | | 91 ms |
| The same with two replies on the screen | | 75 ms |
| Enter to request sent, first prompt / later prompts | 1.8 s / 0.39 s | 0.5 s / 0.36-0.43 s |
| Enter to first text of the reply, first / later | 2.5 s / 1.1 s | 0.9-1.3 s / 1.1 s |
| A command run by the bash tool, 30 in a row: average / longest | 1.0 s / 1.4-1.8 s | 0.28 s / 0.38 s |
| The 30 commands with their prompts and replies | 147-151 s | 125 s |
| Cold: ready for input | 5.9-6.2 s | 3.4-4.0 s |
| Host CPU, idle at the prompt / after a reply (% of one core) | 2.2-2.5 / 1.1-1.4 | 3.5 / 3.2 |
| Host CPU with the tab hidden (paused) | 0.1 | 0.2 |
| Memory of the browser, all processes | 1250-1810 MB | 1505-1540 MB |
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
  - The guest's file cache is not saved, so a resumed session reads only 10 MB of the disk (89 MB cold).
  - Each restore gets fresh kernel randomness.
- **Freehand's libraries are loaded before the snapshot is taken** (`scripts/freehand-launch.py`). Freehand loads
  the Anthropic library when the first prompt is sent, and in the guest `import anthropic` takes 12 s (it defines
  hundreds of data classes). The launcher loads it on a thread of its own and leaves a file when it is done; the
  snapshot waits for that file. A first prompt is then sent after 0.5 s. Without this it took 22 s: Freehand kept
  drawing its "thinking" line meanwhile, and the guest has one CPU for both.
  - The loading starts once Freehand's screen is set up. Beside the start, the two took turns and a cold start
    (which is also what Restart in the page does) showed its input screen after 6.1 to 6.7 s; now after 3.4 s.
    The libraries are loaded 14 s after that, and a prompt entered before then waits.
- **One reply is rehearsed before the snapshot is taken** (the same launcher). The library builds its checks for
  each kind of event when the first one arrives: the first reply of a session took 5.7 s of Freehand's CPU, the
  later ones 4.5 s. The launcher reads one canned reply (thinking, text, a tool call) from a server in its own
  process, the way Freehand reads them. The first text of the first reply is then on screen 0.9 to 1.3 s after
  Enter instead of 2.4 s. The saved machine is 1.5 MB larger for it.
- **Freehand redraws its screen less often** (the same launcher). Drawing the screen takes 35 ms of the guest's
  CPU at an empty prompt and 70 to 90 ms with a reply on it, and Freehand draws it every 0.12 s also when nothing
  has changed, and 30 times a second while the model works. Its terminal library (prompt_toolkit) has two numbers
  for this, and the launcher changes them:
  - the refresh when nothing asks for one, every 5 s instead of every 0.12 s (`UNKERNEL_CC_REFRESH`). Idle at the
    prompt the host's CPU is at 3.5% of a core instead of 38 to 42%. What waits for the refresh is small: a notice
    that goes away by itself stays up to that much longer.
  - at least 0.3 s between two redraws that Freehand's other threads ask for (`UNKERNEL_CC_REDRAW`): the one that
    moves the activity line and the one that receives the reply. The mock's reply, 7.5 s long, then arrives in
    8.4 s instead of 12.2 s: without the limit Freehand redrew for every piece of the reply and fell behind in
    reading it. What the main thread asks for is drawn at once, so a typed key is not held back: with one limit
    for all redraws, keys typed quickly took up to 0.2 s to appear (now 57 ms).
- **Keys are looked up before they are typed** (the same launcher). prompt_toolkit finds what a key is bound to by
  going through all of its bindings, some six hundred, and keeps the answer per key. A key cost 20 ms more the
  first time it was typed, and the first key of all 0.1 s more, while the bindings were put together; and the saved
  machine had never had a key typed, so that was paid again after every load. Text in a script with many
  characters kept paying it. The launcher sorts the bindings by the key they start with and goes through those
  that can match (it compares its answers with prompt_toolkit's own before it takes their place), and looks up
  the keys of a keyboard once Freehand's screen is there. On the saved machine, in turns with the build before:
  the first key 155 ms, now 76 ms; a key typed for the first time 78 ms, now 72 ms (typed before: 67 to 69 ms);
  twelve Japanese characters at once 131 ms, now 91 ms (the same twelve again: 83 ms). `UNKERNEL_CC_KEYS=0`
  leaves prompt_toolkit's own.
- **The mouse is reported only while a button is held** (the same launcher). prompt_toolkit asks the terminal for
  every movement of the mouse and draws the screen again for each report: with the mouse moving over Freehand,
  40% of the guest's CPU and half a core of the host, at an empty prompt as with a reply on the screen. Neither
  it nor Freehand does anything with a movement unless a button is held (which selects text), so the launcher
  has it ask for those only (terminal mode 1002 in place of 1003); the terminal then sends none of the others.
  `UNKERNEL_CC_MOTION=1` leaves prompt_toolkit's own.
- **Free memory is emptied before the snapshot is taken** (`src/vm.mjs`). Memory that was freed keeps what was in
  it: 8 MB of the saved machine. A file of zeros that fills the free memory, and is removed again, leaves it
  empty; the saved machine is 33.3 MB packed instead of 35.4 MB.
- **The disk holds only what is in use** (`scripts/ext4.mjs`). What the install deletes again (pip, what it
  downloaded) and the log of the file system's journal keep their content on the disk: 24 MB of 169 MB.
  `npm run disk` reads the block bitmaps of the cleanly unmounted file system and leaves those blocks out, which
  makes the packed disk 40 MB instead of 45 MB.
- **Restoring starts while the page is still loading** (`src/early.mjs`). The browser reads the file front to back,
  and the disk is nearly half of it. The snapshot is placed before the disk, and a small script right after it starts the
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

Of the 0.55 to 0.65 s to the input screen: the browser has read the 113 MB file after 0.31 to 0.35 s (the snapshot
is being unpacked in the worker meanwhile), the parts are unpacked after 0.37 to 0.42 s, the machine is restored
after 0.52 to 0.6 s, and taking over Freehand and playing its screen into the terminal takes the rest.

Of the 50 to 70 ms for a key: Freehand reads it and finds and runs its binding in 5 to 10 ms, draws its screen in
35 to 45 ms, and the rest is the way through the guest's terminal to the page.

Nearly all of Freehand's own CPU time goes into drawing its screen (`npm run bench:profile`): prompt_toolkit lays
out and compares the whole screen, cell by cell, in Python for every redraw. Of the 4.5 s of CPU that a reply of
9 s takes, 2.8 s are the main thread drawing and 1.5 s the thread that reads the reply; of the 1.3 s for a command,
0.9 s are drawing. Python's garbage collector takes 2.5% of a session.

A command that Freehand runs with its bash tool takes 0.25 s at the start of a conversation and 0.35 s after 30 of
them: the time grows with the conversation.

While a reply streams, the host is at 50% of a core. In the page a reply that the mock sends in 7.5 s is all on
screen 10.5 s after Enter; under Node, 9 s. The mock's own timers run late in the page, where they share a thread
with the machine.

Idle, the 3.5% of a core are Freehand's refresh every 5 s and its timers (one thread wakes ten times a second to
see whether the model is working, another twice a second).

A cold start is guest CPU: 3.4 s for Freehand to draw its input screen and 14 s more until the libraries are
loaded and the reply rehearsed.

## Tried, without gain

- A refresh every 2 s: 5.8 to 7.0% of a core when idle (measured when every 5 s gave 5%). Every 10 s: 3.0 to
  3.2%, but notices stay too long.
- At least 0.2 s between redraws instead of 0.3 s: the main thread draws for 3.5 s of a reply instead of 2.8 s.
  At least 0.5 s: 2.0 s, but the activity line moves twice a second.
- Freehand's animation thread asking for a redraw only as often as one is drawn, and looking twice a second
  instead of ten times whether the model works: idle 3.0 to 3.4% against 3.2 to 4.1%, within the spread.
- Python's garbage collector: the loaded libraries taken out of its reach (`gc.freeze()`) and a higher threshold
  for collections: 0.4 s instead of 0.6 s in a session of 24 s of CPU.
- A guest with 1024 or 512 MiB of memory instead of 2048: the saved machine is 32 MB instead of 34 MB.
- Loading the Anthropic library before Freehand starts, not after its screen is there: the same for a resumed
  session, but a cold start shows its input screen after 13.5 s.
- The pieces of a reply joined into larger ones on the way in (the API sends some forty events a second, and
  Freehand's thread that reads them takes 1.5 to 2 s of CPU for a reply): joined every 0.1 s, a reply takes 4.3 s
  of Freehand's CPU instead of 4.7 s; every 0.3 s, 4.1 s. Nothing is on screen sooner for it, and it means
  rewriting the reply stream between the API and Freehand, so it was left out.
- Two of prompt_toolkit's loops over every cell of the screen replaced by quicker ones (the mouse handlers set a
  row at a time, a style added to each different cell once): a key appeared after 74 to 79 ms either way.
- zstd in place of gzip: the saved machine would be 25 MB instead of 35 MB and the disk 35 MB instead of 40 MB,
  the HTML some 20 MB smaller. Chrome's `DecompressionStream` unpacks neither zstd nor brotli, so the page would
  have to bring a decoder of its own; not done.
- Storing a page of the saved machine's memory once when it occurs twice, or not at all when the disk has it:
  0.3 MB of the 178 MB occur twice, and 10 MB are also a block of the disk.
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
npm run bench:profile -- 2 4    # where Freehand's time goes: two replies and four commands (SAMPLE=0: CPU per turn only)
LAUNCHER=1 COLD=1 npm run bench -- label '{"UNKERNEL_CC_REDRAW":"0"}'    # a session with another setting of the launcher (LAUNCHER=1: as it is in the source)
ENV='{"UNKERNEL_CC_REFRESH":"0"}' npm run bench:idle          # idle CPU with Freehand's own refresh
LAUNCHER=1 COLD=1 npm run bench -- label '{"UNKERNEL_CC_KEYS":"0"}'      # the first key and Japanese text with prompt_toolkit's own lookup
node scripts/e2e.mjs many    # a work folder with 3000 files
```
