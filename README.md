# unkernel-cc

A sample that runs [Pi](https://github.com/earendil-works/pi), a coding agent, on [unkernel](https://github.com/pithings/unkernel), a Linux that runs in the browser. Linux and Pi are packed into a single HTML file, so it runs by opening the file: no server, no install.

Unofficial; not affiliated with the makers of Pi or with Anthropic. You need your own Anthropic API key. (The name is from the first version, which ran Claude Code.)

## Requirements

- Node.js 24 or later (to build)
- Chrome 137 or later (tested on Chrome 159)
- An Anthropic API key (or, for a page built for a gateway, a key for that gateway)

## Build

```sh
npm install
npm run disk     # build a disk with Node.js, Pi, bash and git on it, and save the started machine (about 4 minutes; needs a network)
npm run build    # write dist/unkernel-cc.html (about 136 MB)
```

`npm run disk` keeps the installed disk in `build/install.img` (about 400 MB) and uses it again, so later runs need no network.

Options for `npm run disk`:

- `PACKAGES="bash git fd ripgrep python3"` chooses the Alpine packages to add (from its main and community repositories; the first four are the default).
- `PI_VERSION=x.y.z` installs another version of Pi (`@earendil-works/pi-coding-agent` on npm; 1.10.0 is the tested one).
- `SNAPSHOT=0` leaves out the saved machine: the HTML is about 52 MB smaller, Pi takes about 9 s to start instead of well under 1 s, and its first prompt is sent after 1.3 s instead of 0.2 s.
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
- Pi asks for `claude-opus-5-5` unless told otherwise; `/model` in Pi lists the Anthropic models it knows and switches to one. A model that the gateway has under another name can be added to `~/.pi/agent/models.json` in the page's shell; like all of Pi's settings, that lasts until the page is reloaded.
- Over `http://` to another computer the key is not encrypted; the key screen says so.

`node scripts/fake-gateway.mjs` starts a stand-in gateway on this computer to try it with.

## Run

1. Open `dist/unkernel-cc.html` in Chrome. The picture on the left is that file, drawn to scale: every cell is the same number of bytes, fuller in colour where the data is denser, and it fills in as the browser reads the file.
2. Enter your Anthropic API key and press **Start**.
3. Use Pi on the left. The right side shows the work folder (`~/work`) and a Linux shell.

- Pi runs the commands the model asks for without asking you first. They run in the page's Linux, which has no network and, of your files, only what is in `~/work`.
- Files in `~/work` are saved in the browser and restored the next time you open the file.
- **Upload** (or drop files on the Files panel) puts files into `~/work`; **Download all** saves it as a `.tar.gz`. Both are buttons at the top of the Files panel. Files dropped on Pi are uploaded and named in the prompt.
- Click a file to view it, code in colour. The view follows the file as it changes, and can copy or download it.
- Pi handles the mouse itself: the wheel scrolls the conversation, and text selected with the mouse is copied. Hold Option (Shift on Windows and Linux) to select text with the terminal instead. Links open in a new tab.
- Drag the dividers to resize the panels (double-click to reset); **Hide panel** in the top bar gives Pi the whole width. The buttons next to it list these tips and switch between light and dark (the page follows the system until you do).
- The status bar shows what Pi is doing, the last API calls (a bar for each, taller for slower) and whether the files are saved.
- While the tab is hidden and Pi is idle, it is paused to save power; it resumes when the tab is shown again.
- Closing the tab ends the conversation (the browser asks first); the files stay.

## Test

```sh
npm test             # unit and integration tests (boots Linux under Node; no key, no network)
npm run test:e2e     # opens the built HTML in headless Chrome and exercises the page against a mock API (and a page built for a stand-in gateway)
node scripts/e2e.mjs live    # the real API with a fake key: expects a 401 (needs a network)
```

`npm run bench`, `bench:startup`, `bench:idle`, `bench:tools` and `bench:page` take the measurements recorded in [docs/performance.md](docs/performance.md).

## Notes

- A saved API key is stored unencrypted in the browser, and other HTML files opened from disk in the same browser can read it (they share one storage). It stays until you start once with **Save key in this browser** unchecked; nothing on the work screen removes it.
- Only `~/work` is kept between loads. Pi's own settings, sessions and history start fresh every time.
- The page resumes a machine that was saved at build time with Pi already running, so every load continues that same Pi process. Before it was saved, Pi answered one made-up prompt and was given a new session: what it loads and compiles on first use is then done already, and the conversation starts empty each time ([docs/performance.md](docs/performance.md)). Add `?start=cold` to the URL to boot and start Pi instead.
- The guest has no network. Only Pi's API calls leave the page, straight to `api.anthropic.com` (or to the gateway the page was built for); the key is added on the page side and is never given to the guest. So when the API rejects the key, Pi shows the error it got (`401`, `authentication_error`) and nothing inside Pi can put it right (its `/login` is not what holds the key here): reload the page and enter another key.
- Two things keep the key and your files from going anywhere else: the page forwards only calls to `/v1/messages` and `/v1/models` of that one address (`src/bridge.mjs`), and a Content-Security-Policy written by the build has the browser refuse any other address. What such a call carries is up to what runs in the guest, so treat files from strangers with the usual care.
- Pi runs with one extension, which the page writes into its settings folder (`~/.pi/agent/extensions/unkernel-cc.js`), and one theme, which names the terminal's own colours so that Pi follows the page between light and dark. The extension slows the indicator beside "Working" from twelve frames a second to four. Pi lays out its screen for every frame, which in an emulated Linux is a fifth of a core for as long as the model thinks ([docs/performance.md](docs/performance.md)).
- Pi does not look for a newer version or a newer list of models (`PI_OFFLINE`), and what needs a network (`/share`, `pi install`, `pi update`) does not work.
- The built HTML contains Pi and its npm packages, Node.js, the Linux kernel (GPL-2.0) and Alpine Linux packages, and the typeface Bricolage Grotesque (SIL Open Font License); passing it on means meeting each of their licenses. This repository holds only the source and build steps.

## License

[MIT](LICENSE)
