# unkernel-cc

A sample that runs Claude Code on [unkernel](https://github.com/pithings/unkernel), a Linux that runs in the browser. Linux and Claude Code are packed into a single HTML file, so it runs by opening the file: no server, no install.

Unofficial; not affiliated with Anthropic. You need your own Anthropic API key.

## Requirements

- Node.js 24 or later (to build)
- Chrome 137 or later (tested on Chrome 158)
- An Anthropic API key

## Build

```sh
npm install
npm run disk     # build a disk with Claude Code, bash and git on it (about 30 s; downloads about 400 MB)
npm run build    # write dist/unkernel-cc.html (about 270 MB)
```

`PACKAGES="bash git python3" npm run disk` adds other Alpine packages. `CLAUDE_VERSION=x.y.z npm run disk` installs another version of Claude Code.

## Run

1. Open `dist/unkernel-cc.html` in Chrome.
2. Enter your Anthropic API key and press **Start**.
3. Use Claude Code on the left. The right side shows the work folder (`~/work`) and a Linux shell.

- Files in `~/work` are saved in the browser and restored the next time you open the file.
- **Upload** (or drop files on the Files panel) puts files into `~/work`; **Download all** saves it as a `.tar.gz`. Click a file to view or download it.
- Drag the dividers to resize the panels (double-click to reset).
- The status bar shows what Claude Code is doing, the last API call and whether the files are saved.
- While the tab is hidden and Claude Code is idle, it is paused to save power; it resumes when the tab is shown again.

## Test

```sh
npm test             # unit and integration tests (boots Linux under Node; no key, no network)
npm run test:e2e     # opens the built HTML in headless Chrome and exercises the page against a mock API
node scripts/e2e.mjs live    # the real API with a fake key: expects a 401 (needs a network)
```

`npm run bench`, `bench:startup`, `bench:idle` and `bench:page` take the measurements recorded in [docs/performance.md](docs/performance.md).

## Notes

- A saved API key is stored unencrypted in the browser.
- The guest has no network. Only Claude Code's API calls leave the page, straight to `api.anthropic.com`; the key is added on the page side and is never given to the guest.
- Do not redistribute the built HTML. It contains the Claude Code binary, the Linux kernel (GPL-2.0) and Alpine Linux packages. This repository holds only the source and build steps.

## License

[MIT](LICENSE)
