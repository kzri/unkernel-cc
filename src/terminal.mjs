// The terminals: xterm.js in the colours of the page, and the few things a program asks of its
// terminal that xterm.js leaves to the page: setting the clipboard, opening links and showing a title.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { clipboardText, linkTarget } from "./osc.mjs";

// Two sets of colours, for the page in light and in dark. The background is the panels' (--panel in style.css), and
// the hues are those of the parts of the page. Six of the 256 colours that programs can name by number are given a
// tint of their own: Pi's theme uses them behind messages and tool calls (THEME in vm.mjs), and so the same output
// reads well in both.
const tints = (byNumber) => { const list = []; for (const [number, colour] of Object.entries(byNumber)) list[number - 16] = colour; return list; };
const LIGHT = {
  background: "#ffffff", foreground: "#11131f", cursor: "#3346ff", cursorAccent: "#ffffff", selectionBackground: "#c9d0ff", selectionInactiveBackground: "#e0e3f5",
  black: "#11131f", red: "#c2310f", green: "#0a7a50", yellow: "#8a5f00", blue: "#3346ff", magenta: "#b0276f", cyan: "#0b7083", white: "#4a4e63",
  brightBlack: "#696e85", brightRed: "#c2310f", brightGreen: "#0a7a50", brightYellow: "#8a5f00", brightBlue: "#3346ff", brightMagenta: "#b0276f", brightCyan: "#0b7083", brightWhite: "#11131f",
  extendedAnsi: tints({ 17: "#e6e9ff", 22: "#e0f4ea", 52: "#ffe5de", 53: "#ffe8f2", 58: "#ffefbf", 236: "#eef0f5" }),
  scrollbarSliderBackground: "rgba(17, 19, 31, 0.16)", scrollbarSliderHoverBackground: "rgba(17, 19, 31, 0.3)", scrollbarSliderActiveBackground: "rgba(51, 70, 255, 0.6)",
};
const DARK = {
  background: "#0f1019", foreground: "#eceef7", cursor: "#8b97ff", cursorAccent: "#0f1019", selectionBackground: "#37409a", selectionInactiveBackground: "#2a2e4c",
  black: "#3a3e54", red: "#ff7f66", green: "#4fd0a0", yellow: "#ffcb45", blue: "#929dff", magenta: "#ff9fcb", cyan: "#63d4e6", white: "#c3c7da",
  brightBlack: "#8a90ab", brightRed: "#ff9a85", brightGreen: "#7ae0ba", brightYellow: "#ffd978", brightBlue: "#b0b8ff", brightMagenta: "#ffbcdb", brightCyan: "#92e2ef", brightWhite: "#ffffff",
  extendedAnsi: tints({ 17: "#23285a", 22: "#143a2c", 52: "#4a1d17", 53: "#45233a", 58: "#4a3a0c", 236: "#20222f" }),
  scrollbarSliderBackground: "rgba(236, 238, 247, 0.16)", scrollbarSliderHoverBackground: "rgba(236, 238, 247, 0.3)", scrollbarSliderActiveBackground: "rgba(139, 151, 255, 0.6)",
};

// Opens a terminal in `el` and keeps it sized to it.
//   onCopy(text):   the program set the clipboard (Pi does when text is selected with the mouse)
//   onTitle(title): the program set the window title
//   onLink(url):    the pointer is over a link (url) or has left it (null); a click opens it in a new tab
export function createTerminal(el, { fontSize = 13, scrollback = 5000, onCopy = () => {}, onTitle = () => {}, onLink = () => {} } = {}) {
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas, "Liberation Mono", monospace',
    fontSize, lineHeight: 1.15, cursorBlink: true, scrollback, theme: LIGHT,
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
  return { term, refit, setDark(dark) { term.options.theme = dark ? DARK : LIGHT; } };
}
