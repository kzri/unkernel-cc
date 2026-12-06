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
npm run disk     # build a disk with Claude Code on it (about 30 s; downloads about 400 MB)
npm run build    # write dist/unkernel-cc.html (about 260 MB)
```

## Run

1. Open `dist/unkernel-cc.html` in Chrome.
2. Enter your Anthropic API key and press **Start**.
3. Use Claude Code on the left. The right side shows the work folder (`~/work`) and a Linux shell.

Files in `~/work` are saved in the browser and restored the next time you open the file.

## Notes

- A saved API key is stored unencrypted in the browser.
- Do not redistribute the built HTML. It contains the Claude Code binary, the Linux kernel (GPL-2.0) and Alpine Linux packages. This repository holds only the source and build steps.

## License

[MIT](LICENSE)
