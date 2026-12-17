// The terminals: xterm.js with one colour scheme for the whole page, and the few things a program asks of its
// terminal that xterm.js leaves to the page: setting the clipboard, opening links and showing a title.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { clipboardText, linkTarget } from "./osc.mjs";

// The background is the panels' (--panel in style.css); the cursor takes the page's accent.
const THEME = {
  background: "#0b0f17", foreground: "#e4e8f1", cursor: "#e2c792", cursorAccent: "#0b0f17", selectionBackground: "#2b4a80", selectionInactiveBackground: "#22324f",
  black: "#414b61", red: "#f47670", green: "#4fc590", yellow: "#e6b656", blue: "#7ea8ff", magenta: "#b49cff", cyan: "#54c7d2", white: "#b6bece",
  brightBlack: "#66728b", brightRed: "#ff9d97", brightGreen: "#74dba9", brightYellow: "#f3cd7d", brightBlue: "#a6c3ff", brightMagenta: "#cdbbff", brightCyan: "#84dde6", brightWhite: "#ffffff",
  scrollbarSliderBackground: "rgba(150, 170, 210, 0.16)", scrollbarSliderHoverBackground: "rgba(150, 170, 210, 0.28)", scrollbarSliderActiveBackground: "rgba(226, 199, 146, 0.45)",
};

// Opens a terminal in `el` and keeps it sized to it.
//   onCopy(text):   the program set the clipboard (Pi does when text is selected with the mouse)
//   onTitle(title): the program set the window title
//   onLink(url):    the pointer is over a link (url) or has left it (null); a click opens it in a new tab
export function createTerminal(el, { fontSize = 13, scrollback = 5000, onCopy = () => {}, onTitle = () => {}, onLink = () => {} } = {}) {
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, "Liberation Mono", monospace',
    fontSize, lineHeight: 1.15, cursorBlink: true, scrollback, theme: THEME,
    macOptionIsMeta: true, // Option+key reaches the program as Alt (word movement in shells, Pi shortcuts)
    // A program that tracks the mouse (Pi does) gets the presses and the drags; with Option (Shift elsewhere)
    // held the terminal selects text itself.
    macOptionClickForcesSelection: true,
    linkHandler: {
      activate(event, uri) { const url = linkTarget(uri); if (url) window.open(url, "_blank", "noopener,noreferrer"); },
      hover(event, uri) { onLink(linkTarget(uri)); },
      leave() { onLink(null); },
    },
  });
  term.parser.registerOscHandler(52, (data) => { const text = clipboardText(data); if (text !== null) onCopy(text); return true; });
  // A program may ask to be told of every movement of the mouse (mode 1003). Pi does, to mark what the pointer is
  // over, and works on every report: with the pointer moving over it, a third of a core (docs/performance.md), and
  // on a page the pointer crosses the terminal all the time. So that mode is not taken. Presses, the wheel and
  // movement while a button is held (modes 1000 and 1002, which Pi asks for as well) are reported as ever.
  term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => params.length === 1 && params[0] === 1003);
  term.onTitleChange(onTitle);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const refit = () => { try { fit.fit(); } catch { /* not laid out yet */ } };
  refit();
  new ResizeObserver(refit).observe(el);
  return { term, refit };
}
