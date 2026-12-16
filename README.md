# unkernel-cc

A sample that runs [Freehand](https://github.com/microsoft/FreeHand), a coding agent, on [unkernel](https://github.com/pithings/unkernel), a Linux that runs in the browser. Linux and Freehand are packed into a single HTML file, so it runs by opening the file: no server, no install.

Unofficial; not affiliated with Microsoft or Anthropic. You need your own Anthropic API key. (The name is from the first version, which ran Claude Code.)

## Requirements

- Node.js 24 or later (to build)
- Chrome 137 or later (tested on Chrome 159)
- An Anthropic API key (or, for a page built for a gateway, a key for that gateway)

## Build

```sh
npm install
npm run disk     # build a disk with Python, Freehand, bash and git on it, and save the started machine (about 3 minutes; needs a network)
npm run build    # write dist/unkernel-cc.html (about 113 MB)
```

`npm run disk` keeps the installed disk in `build/install.img` (about 170 MB) and uses it again, so later runs need no network.

Options for `npm run disk`:

- `PACKAGES="bash git nodejs"` adds other Alpine packages.
- `FREEHAND_VERSION=x.y.z` installs another version of Freehand (`freehand-ai` on PyPI; 0.1.5 is the tested one).
- `SNAPSHOT=0` leaves out the saved machine: the HTML is about 45 MB smaller, Freehand takes about 4 s to start instead of well under 1 s, and a first prompt entered in the 15 s after that waits until its libraries are loaded.
- `REINSTALL=1` downloads and installs again.

### A gateway instead of api.anthropic.com

```sh
API_URL=https://litellm.example.com npm run build
```

builds a page whose API calls go to a gateway that speaks the Anthropic API, such as LiteLLM. Without `API_URL` they go to `api.anthropic.com`. `npm run disk` does not have to be run again for this.

- The address is the one under which the gateway serves Anthropic's Messages API (`/v1/messages` is added to it); it may end in a path (`http://localhost:4000/anthropic`).
- The key is still entered when the page is used. It is the gateway's key and is sent as `Authorization: Bearer`.
- The address is fixed in the built file. The key screen names it, and nothing at run time changes it.
- The browser calls the gateway itself, so the gateway has to be reachable from it and has to accept requests from other origins (CORS); a page opened from disk has the origin `null`. LiteLLM accepts every origin unless `LITELLM_CORS_ORIGINS` narrows it.
- Freehand asks for `claude-opus-5-5` unless told otherwise; `/model` in Freehand lists the models the gateway reports and switches to one.
- Over `http://` to another computer the key is not encrypted; the key screen says so.

`node scripts/fake-gateway.mjs` starts a stand-in gateway on this computer to try it with.

## Run

1. Open `dist/unkernel-cc.html` in Chrome.
2. Enter your Anthropic API key and press **Start**.
3. Use Freehand on the left. The right side shows the work folder (`~/work`) and a Linux shell.

- Freehand runs the commands the model asks for without asking you first. They run in the page's Linux, which has no network and, of your files, only what is in `~/work`.
- Files in `~/work` are saved in the browser and restored the next time you open the file.
- **Upload** (or drop files on the Files panel) puts files into `~/work`; **Download all** saves it as a `.tar.gz`. Both are buttons at the top of the Files panel. Files dropped on Freehand are uploaded and named in the prompt.
- Click a file to view it, code in colour. The view follows the file as it changes, and can copy or download it.
- Freehand handles the mouse itself. Hold Option (Shift on Windows and Linux) to select text with the terminal instead. Links open in a new tab.
- Drag the dividers to resize the panels (double-click to reset); **Hide panel** in the top bar gives Freehand the whole width. The button next to it lists these tips.
- The status bar shows what Freehand is doing, the last API calls (a bar for each, taller for slower) and whether the files are saved.
- While the tab is hidden and Freehand is idle, it is paused to save power; it resumes when the tab is shown again.
- Closing the tab ends the conversation (the browser asks first); the files stay.

## Test

```sh
npm test             # unit and integration tests (boots Linux under Node; no key, no network)
npm run test:e2e     # opens the built HTML in headless Chrome and exercises the page against a mock API (and a page built for a stand-in gateway)
node scripts/e2e.mjs live    # the real API with a fake key: expects a 401 (needs a network)
```

`npm run bench`, `bench:startup`, `bench:idle`, `bench:tools`, `bench:profile` and `bench:page` take the measurements recorded in [docs/performance.md](docs/performance.md).

## Notes

- A saved API key is stored unencrypted in the browser. It stays until you start once with **Save key in this browser** unchecked; nothing on the work screen removes it.
- Only `~/work` is kept between loads. Freehand's own settings, history and conversations start fresh every time.
- The page resumes a machine that was saved at build time with Freehand already running, so every load continues that same Freehand process. The conversation starts empty each time. Add `?start=cold` to the URL to boot and start Freehand instead.
- The guest has no network. Only Freehand's API calls leave the page, straight to `api.anthropic.com` (or to the gateway the page was built for); the key is added on the page side and is never given to the guest. So when the API rejects the key, Freehand's own advice (set `UNKERNEL_CC_KEY`, `/login`) does not apply: reload the page and enter another key.
- Freehand is started through a small launcher (`scripts/freehand-launch.py`) that loads its libraries and looks up its key bindings ahead of time, makes it redraw its screen less often and has the mouse reported only while a button is held; in an emulated Linux each of these costs far more than on a real computer ([docs/performance.md](docs/performance.md)).
- The built HTML contains Freehand and its Python packages, Python, the Linux kernel (GPL-2.0) and Alpine Linux packages; passing it on means meeting each of their licenses. This repository holds only the source and build steps.

## License

[MIT](LICENSE)
