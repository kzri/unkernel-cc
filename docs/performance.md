# Performance

Measured 2026-12-18 on an Apple M4 Pro with Chrome 159 (headless, page opened from `file://`) and Node 24, with
Pi 1.10.0 on Node.js 24.24 and unkernel 0.3.0-261211, against the built-in mock API. The other columns are the page
as it was with the agents it ran before, measured on the same computer: Freehand 0.1.5 (commit ee6d251, two days
earlier) and Claude Code 2.1.337 (commit 314b4bf). "Cold" is the page without the saved machine (`SNAPSHOT=0`, or
`?start=cold`).

The same build measures up to 20% apart from one hour to the next on this computer. Where two ways are compared
below, they were measured in turns.

## Results

| | Claude Code | Freehand | Pi |
| --- | --- | --- | --- |
| Size of the HTML | 364 MB | 113 MB | 136 MB |
| The disk: content / packed | 420 / 192 MB | 148 / 40 MB | 187 / 52 MB |
| The saved machine, packed | 70 MB | 33 MB | 39 MB |
| First paint (the key screen, which fades in) | 0.13-0.30 s | 0.13-0.14 s | 0.13-0.14 s |
| Page open to ready for input | 1.2-1.7 s | 0.55-0.67 s | 0.59-0.63 s |
| A key appears on screen after | 64 ms | 50-70 ms | 21-23 ms |
| The first key after the page is opened | | 76 ms | 32-33 ms |
| Twelve Japanese characters, entered at once | | 91 ms | 56-61 ms |
| A key with two replies on the screen | | 75 ms | 20-22 ms |
| Enter to request sent, first prompt / later prompts | 1.8 s / 0.39 s | 0.5 s / 0.36-0.43 s | 0.19-0.22 s / 0.10-0.15 s |
| Enter to first text of the reply, first / later | 2.5 s / 1.1 s | 0.9-1.3 s / 1.1 s | 0.24-0.27 s / 0.17-0.20 s |
| A reply of 7.5 s: CPU of the host, first / later | | 7.6-8.0 s / 5.7-6.0 s | 3.9-4.1 s / 3.3-3.5 s |
| A command run by the bash tool, in a row: average / longest | 1.0 s / 1.4-1.8 s | 0.28 s / 0.38 s | 0.16 s / 0.25 s |
| One such command with its prompt and replies | 5 s | 4.2 s | 3.6 s |
| Cold: ready for input | 5.9-6.2 s | 3.4-4.0 s | 8.7-9.9 s |
| Restart in the page: ready for input | | 3.4 s, libraries 14 s later | 7.5-7.9 s |
| Host CPU, idle at the prompt / after a reply (% of one core) | 2.2-2.5 / 1.1-1.4 | 3.5 / 3.2 | 0.2-0.4 / 0.2 |
| Host CPU while a reply streams | 30 | 50 | 41-50 |
| Host CPU while waiting for the API to answer | 30 | | 18 |
| Host CPU with the tab hidden (paused) | 0.1 | 0.2 | 0.3-0.5 |
| Memory of the browser, all processes | 1250-1810 MB | 1505-1540 MB | 1480-1690 MB |
| Memory in use in the guest after a few prompts | about 330 MB | about 110 MB | about 90 MB |

Of the browser's memory, the page's own process has 530 to 670 MB; the rest are the browser's other processes.

Freehand showed a reply a paragraph at a time, so its "first text" was a first paragraph (the mock sends one every
0.3 s); Pi and Claude Code show words as they come.

Starting a program in the guest (the same for all three, it is unkernel's work): `git --version` 0.9 ms,
`bash -c true` 2.2 ms, `bash -lc 'ls /usr/bin | wc -l'` 13 ms.

A work folder with 3000 files: listed 1.0 s and saved 1.3 s after the shell command that makes them starts; the
list draws 2000 rows at most.

## Pi and Freehand side by side

Before the page moved to Pi, and before anything was tuned for it, both were booted cold under Node, in turns, with
the same steps (three runs each):

| | Freehand | Pi |
| --- | --- | --- |
| A key appears on screen after | 60-77 ms | 36-49 ms |
| A key with two replies on the screen | 77-103 ms | 17-20 ms |
| Enter to request sent, a later prompt | 0.42-0.43 s | 0.18-0.19 s |
| Enter to first text of the reply, a later prompt | 0.87-1.31 s | 0.25 s |
| A reply: CPU in the guest / of the host, in 14 s from Enter | 3.6-3.8 / 5.7-6.0 s | 3.6-3.8 / 5.9-6.2 s |
| Host CPU when idle | 3.3-4.5% | 0.5-0.8% |
| The input screen after | 3.4-3.5 s, libraries 15 s later | 8.6-9.1 s |
| Started a second time (what Restart does) | 3.4-3.6 s | 7.0 s |
| Memory in use in the guest | 141 MB | 83 MB |

Freehand drew its whole screen in Python for every key and for every redraw; Pi writes the lines that changed, and
Node compiles what runs often. What a reply cost was the same then: Pi drew for every piece of it and wrote four
times as much to the terminal (300 KB against 75 KB in a session with two replies). Pi is the larger of the two: Node.js
is 47 MB and npm installs 172 MB for Pi (the libraries of other model providers among them, OpenAI's alone
35 MB), of which 89 MB are kept; the disk has 187 MB on it against 148 MB.

## What makes it so

- **The machine is resumed, not started.** `npm run disk` starts the machine the way the page does, waits until
  Pi sits idle at its input screen and saves it with unkernel's snapshot (`src/snapshot.mjs`). The page
  restores that and takes over the running Pi. The snapshot is tied to its disk image by a build id; without
  a match, or with any switch that changes the setup, the page boots as before.
  - The saved state is stored in gzipped segments of 16 MB and inflated one at a time.
  - The guest's file cache is not saved, so a resumed session reads only 5 MB of the disk (80 MB cold).
  - Each restore gets fresh kernel randomness.
- **Pi answers one prompt before the snapshot is taken** (`snapshot()` in `src/vm.mjs`). Pi loads the code for a
  request when the first one is made, and Node compiles a function once it has run often. A Pi that has done nothing
  yet sends its first prompt after 1.2 s (a later one after 0.2 s), uses 7 s of the guest's CPU for the first reply
  (3.6 s for a later one), shows the first key after 110 to 140 ms and twelve Japanese characters after 150 to
  170 ms. So the build has it answer a made-up reply first: the mock API asks for a command to be run and then
  answers in Markdown (headings, lists, code in three languages, a table). After that the build types a line of
  text and deletes it, and starts a new session with `/new`. What all of this loaded and compiled is in the saved
  machine; the conversation is not.
  - The made-up reply is long: some 1100 pieces over 23 s. In a session that starts cold, a reply costs 3.5 s of
    the guest's CPU at first and 1.5 to 2 s from the fourth on, as Node compiles what draws it once more, to run
    faster. With a reply a sixth as long, the first reply of a resumed session took 4.4 s of CPU and a key appeared
    after 31 ms; now 3.1 s and 19 ms. A reply sixteen times as long gave the same as six.
  - The prompt is given to Pi as an argument, not typed: a typed prompt stays in the list that the up arrow
    goes through, across `/new`.
  - The file of the rehearsed session is removed. A test resumes the built machine and checks that the first
    request carries the first prompt only.
- **The pieces of a reply reach Pi together** (`src/bridge.mjs`). Pi draws its screen for every piece of a reply
  that reaches it on its own, and three quarters of the CPU a reply costs it is drawing (Node's profiler in the
  guest: 2.6 of 3.5 s). The API sends dozens of pieces a second, the mock forty. The bridge passes the first four
  on at once (the head of a reply and the first of its text) and after that at most every 0.1 s, with whatever has
  arrived meanwhile; the bytes and their order are not touched. Measured in turns on the resumed machine, the first reply takes 2.0 to 2.1 s of the guest's CPU instead
  of 3.0 to 3.4 s and 3.8 s of the host's instead of 5.8 to 6.1 s, the second 1.8 to 2.2 s instead of 2.5 to 2.8 s.
  Held for 0.05 s a reply cost a fifth more than that, for 0.15 s a tenth less. The rehearsal before the snapshot
  is not held back: it is there to have Pi draw often.
- **Node's compile cache is in the saved machine** (`snapshot()` in `src/vm.mjs`). Node keeps the code it has
  compiled for a program and reads it at the next start, but writes it only when the program exits, and the Pi
  that is saved never does. So the build starts Pi once before that and leaves it again. The cache (2.6 MB) is in
  `/tmp`, which is in memory and so in the saved machine. Restart in the page shows Pi's input screen after 7.4 to
  7.5 s instead of 8.4 to 8.5 s.
- **Pi's working indicator turns more slowly** (the extension in `src/vm.mjs`). Beside "Working", Pi shows an
  indicator of ten frames, 80 ms apart, and lays out its whole screen for each. The page gives Pi an extension
  that sets one of four frames, 250 ms apart (`setWorkingIndicator`). Measured in turns on two saved machines:
  while Pi waits for the API to answer, the host is at 18% of a core instead of 31% (the guest at 10% instead of
  16%), and a reply costs the host 7% less. Loading an extension makes a cold start 2.7 s longer without Node's
  compile cache and 0.3 s with it, so Restart takes 7.5 to 7.9 s; a new session (`/new`) takes as long as before.
- **A resumed terminal is shown the last screen, not all that was written** (`terminalPrelude` in
  `src/snapshot.mjs`). Before the machine is saved, Pi is made to draw its whole screen once more (it does when its
  terminal changes size). Of everything it wrote before that, the page plays only what it set in the terminal (the
  alternate screen, mouse reports, the title, each as it was set last), and then that one screen: 3 KB instead of
  the 90 KB that the rehearsal had written.
- **The mouse is reported only while a button is held** (`src/terminal.mjs`). Pi asks its terminal for every
  movement of the mouse, to mark what the pointer is over, and works on each report: with the pointer moving over
  it, the host is at 33% of a core at 60 reports a second and at 15% at 20 a second (idle: 1%). On a page the
  pointer crosses the terminal all the time, so the terminal does not take that mode (1003). Presses, the wheel
  and movement with a button held (modes 1000 and 1002) are reported as before, so clicking, scrolling and
  selecting work; what Pi would mark under a resting pointer is not marked.
- **What Pi mapped from files to start is not in the saved machine** (`src/vm.mjs`). A quarter of the memory with
  content in the saved machine was the same as blocks of the disk: 46 MB, 18 MB packed, most of it Node's own
  code, which Pi has mapped from its file. Once it has started, Pi uses 18 MB of that (the kernel can tell:
  `clear_refs`, then `Referenced` in `smaps`). When Pi makes its first API call during the build, and has started
  with that, the build makes the guest short of memory, step by step, with a file of zeros in memory: the kernel
  then lets go of pages that it can read from the disk again, all but 15 MB of them. Only then is the call
  answered, and what the rehearsal uses is read back. The saved machine is 39 MB packed instead of 44 MB and the
  HTML 136 MB instead of 143 MB, and nothing measures slower.
  - Done after the rehearsal instead, the saved machine was 35 MB, but a resumed Pi had to read back what it
    uses (23 MB of the disk instead of 5 MB): the first text of the first reply came after 0.34 to 0.36 s instead
    of 0.25 to 0.27 s, and keys typed in the first seconds after 42 ms instead of 22 ms.
- **Free memory is emptied before the snapshot is taken** (`src/vm.mjs`). Memory that was freed keeps what was in
  it. A file of zeros that fills the free memory, and is removed again, leaves it empty.
- **Source maps and type declarations are left out** (`scripts/mkdisk.mjs`). Of the 172 MB that npm installs for
  Pi, 81 MB are files that nothing reads when it runs (`*.map`, `*.d.ts`, `*.d.mts`). Without them the packed disk
  is 52 MB instead of 64 MB and the HTML 141 MB instead of 154 MB.
- **The disk holds only what is in use** (`scripts/ext4.mjs`). What the install deletes again (npm, what it
  downloaded, the files above) and the log of the file system's journal keep their content on the disk: 206 MB
  of 392 MB. `npm run disk` reads the block bitmaps of the cleanly unmounted file system and leaves those blocks
  out.
- **Restoring starts while the page is still loading** (`src/early.mjs`). The browser reads the file front to back,
  and the disk is more than half of it. The snapshot is placed before the disk, and a small script right after it
  starts the worker and hands the snapshot over; unpacking it then runs alongside the reading of the disk.
- **A program in the guest gets the same addresses every time it starts** (no address-space randomisation;
  unkernel boots that way since 0.3.0-261207). unkernel finds the code it has translated by address, so with
  randomisation every `bash` and `git` was translated from nothing again.
- **The disk is unpacked as it is read** (`src/lazy-disk.mjs`). The image is stored as independently gzipped chunks
  of 64 blocks; a chunk is inflated when the guest first reads it.
- **Base64 is decoded natively** (`Uint8Array.fromBase64`), and each embedded `<script>` is removed from the page as
  soon as it is decoded. The kernel and Alpine are inflated in the worker, not on the page.
- **Buffers that are done with are freed at once** (detached), not left to the garbage collector: the copy of the
  guest's memory that the restore works from is 190 to 200 MB.
- **Pi is paused while the tab is hidden and it is idle** (`SIGSTOP`, then `SIGCONT`). It is never paused
  while a request is in flight or while it is drawing output, so work in progress continues in the background.
- **The file list scales.** Counts are kept as files change instead of being recounted, deletions are one pass
  however many paths are gone, and at most 2000 rows are drawn.

## Where the remaining time goes

Of the 0.59 to 0.61 s to the input screen: the browser has read the 136 MB file after 0.38 to 0.40 s (the snapshot
is being unpacked in the worker meanwhile), the parts are unpacked after 0.45 to 0.48 s, the machine is restored
after 0.56 to 0.58 s, and taking over Pi and playing its screen into the terminal takes the rest.

While a reply streams, the host is at 41 to 50% of a core, and nearly all of what Pi does then is drawing its
screen, ten times a second for the reply and four times for the indicator that turns beside it. A reply that the
mock sends in 7.5 s has arrived after 8.2 to 8.4 s under Node (the mock's own timers run late there) and is all on
screen 9.0 to 9.6 s after Enter in the page, where they share a thread with the machine. The first reply after a
resume takes a tenth more CPU than the next, most likely because unkernel translates the guest's code again after
every load, and with it the code that Node had compiled.

While Pi waits for the API to answer, the host is at 18% of a core, with the indicator drawn four times a second.
(Bytes are written four times a second then; what else Pi does in that time was not looked into.)

A cold start is guest CPU: 9 s for Pi to draw its input screen, and 7.4 s when Node has its compile cache from a
start before, as it has for Restart in the page (whether Pi's files are in the guest's cache makes 0.1 s). Node's profiler in the guest: 6.2 s of it are loading
Pi's 89 files of code, 2.6 s to compile and link them and 3.5 s to run what they do when loaded. Then comes what the
rehearsal spares a resumed session.

In the first 3 s after a resume, and once more some 6 to 12 s after it, Node's garbage collector runs on its own
threads (0.3 s of CPU each time); after that Pi is idle at 0.2 to 0.4% of a core. The page's own measurement
sends its first prompt some 7 s after the resume, and from one build of the saved machine to the next that request
leaves after 0.19 to 0.35 s (under Node, where it is sent later, after 0.17 to 0.20 s): where the collector's work
falls differs with the state Node was saved in.

## Tried, without gain

- Node's flags (`NODE_OPTIONS`, cold starts in turns): `--single-threaded` and `--no-opt` measured the same as
  none. With `--jitless` no request left Pi within a minute.
- A rehearsal sixteen times as long as the first one, in place of six times: the same.
- Pi left idle for a minute before the snapshot, so that Node gives memory back: the saved machine was 40 MB
  instead of 44.5 MB, but the keys typed first after a resume appeared after 38 to 43 ms instead of 20 ms. With the
  rehearsal's typing repeated after the minute, the first reply took 2.2 to 2.5 s of CPU instead of 2.0 to 2.1 s.
  Idle for 20 s: 2 MB smaller, the first key and the first request each 10 ms later.
- The disk holding on to the last 8 MB of the chunks it has inflated, in place of all of them (23 MB in a
  session then, 80 MB after a cold start): the page's process measured 656 to 661 MB with and 652 to 658 MB
  without.

## Looked at and not taken

- Pi's regular screen in place of its full screen (`tuiMode`): the later replies of a session take 1.3 to 1.5 s
  of the guest's CPU instead of 1.5 to 1.8 s. The full screen is Pi's default, and it keeps scrolling and
  selecting inside Pi.
- A guest with 1024 MiB of memory instead of 2048, in turns: the saved machine is 0.4 MB smaller packed and the
  page's process has 600 to 620 MB instead of 630 to 634 MB. It halves what the commands that Pi runs can use:
  Node's own limit for its heap is 547 MB instead of 1099 MB, and `/tmp` holds 499 MB instead of 1003 MB. (A
  first measurement gave 4 MB and 40 MB; it compared two builds, and those differ by as much.)
- A second Pi in the saved machine, started and idle, for Restart to take over at once (the first time): the
  saved machine is 56 MB packed instead of 39 MB, the HTML 23 MB larger, and 70 MB more of the guest's memory are
  in use. Restart is rare, and it takes 7.5 s without.
- Removing the packages in `node_modules` that Pi never loads. Its own code is in one bundle (89 files) that
  holds all of them but two; the 60 MB of packages beside it are for extensions that import Pi's packages. An
  extension written in the page would stop working.
- zstd in place of gzip: Chrome's `DecompressionStream` unpacks neither zstd nor brotli, so the page would have to
  bring a decoder. In chunks as the disk has them (every fifth one tried, level 19) zstd is 12% smaller, which
  makes the HTML some 8 MB smaller, and a decoder in JavaScript (fzstd) takes three times as long as gzip.
- The embedded parts as bytes in a page of a one-byte encoding, with the few that HTML would change escaped, in
  place of base64. For the disk (52 MB) that is 53 MB instead of 69 MB, and it decodes to the same bytes, but Chrome
  reads that page in 0.32 s instead of 0.16 s and decoding takes 0.18 s instead of 0.01 s, for which it has a call
  of its own with base64. (Escaping 32 more values, so that the text stays at one byte a character: 59 MB,
  0.29 s and 0.18 s.) For all parts that is 33 MB less to keep and about twice the time to the input screen.
- From the time this page ran Freehand or Claude Code, and not measured again: storing a page of the saved
  machine's memory once when it occurs twice (0.3 MB of 178 MB did), more guest memory, the work folder on the
  guest's disk instead of 9p, read-ahead on the disk; unkernel's own JIT off was about nine times slower.

## Before: Freehand and Claude Code

Up to commit ee6d251 the page ran Freehand, a Python program, through a launcher that loaded its libraries ahead
of time, limited how often it redrew its screen, indexed its key bindings and had the mouse reported only while a
button was held. `git show ee6d251:docs/performance.md` describes that, with a profile of where its time went.

Up to commit 314b4bf it ran Claude Code: its garbage collection timer and concurrent collector off, only the first
tier of its JIT, a start date reset after a restore. `git show 314b4bf:docs/performance.md` has it.

## Reproduce

```sh
npm run bench:page       # page load, memory and session timings in headless Chrome
QUERY=start=cold npm run bench:page    # the same without the saved machine
QUERY=early=0 npm run bench:page       # the same without starting the worker while the page loads
npm run bench            # session timings and the CPU of a reply under Node (COLD=1: without the saved machine)
npm run bench:startup    # disk reads and the terminal path during a cold start, and a second start
npm run bench:idle       # host CPU: idle, while a reply streams, paused (COLD=1: after a boot)
npm run bench:tools      # starting programs, and 25 commands run by Pi's bash tool
COLD=1 npm run bench -- label '{"NODE_OPTIONS":"--single-threaded"}'    # a session with another setting of Node
npm run bench -- label '{}' 2 '{"batchMs":0}'                           # a session with the pieces of a reply passed on as they come
node scripts/e2e.mjs many    # a work folder with 3000 files
```
