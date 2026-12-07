// The terminals: xterm.js with one colour scheme for the whole page, and the few things a program asks of its
// terminal that xterm.js leaves to the page: setting the clipboard, opening links and showing a title.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { clipboardText, linkTarget } from "./osc.mjs";

const THEME = {
  background: "#0d1117", foreground: "#e6edf3", cursor: "#e6edf3", cursorAccent: "#0d1117", selectionBackground: "#264f78",
  black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
  brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364", brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#ffffff",
};

// Opens a terminal in `el` and keeps it sized to it.
//   onCopy(text):   the program set the clipboard (Claude Code does when text is selected with the mouse)
//   onTitle(title): the program set the window title
//   onLink(url):    the pointer is over a link (url) or has left it (null); a click opens it in a new tab
export function createTerminal(el, { fontSize = 13, scrollback = 5000, onCopy = () => {}, onTitle = () => {}, onLink = () => {} } = {}) {
  const term = new Terminal({
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    fontSize, lineHeight: 1.15, cursorBlink: true, scrollback, theme: THEME,
    macOptionIsMeta: true, // Option+key reaches the program as Alt (word movement in shells, Claude Code shortcuts)
    // A program that tracks the mouse (Claude Code does) gets the drags; with Option (Shift elsewhere) held the
    // terminal selects text itself.
    macOptionClickForcesSelection: true,
    linkHandler: {
      activate(event, uri) { const url = linkTarget(uri); if (url) window.open(url, "_blank", "noopener,noreferrer"); },
      hover(event, uri) { onLink(linkTarget(uri)); },
      leave() { onLink(null); },
    },
  });
  term.parser.registerOscHandler(52, (data) => { const text = clipboardText(data); if (text !== null) onCopy(text); return true; });
  term.onTitleChange(onTitle);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const refit = () => { try { fit.fit(); } catch { /* not laid out yet */ } };
  refit();
  new ResizeObserver(refit).observe(el);
  return { term, refit };
}
