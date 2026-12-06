// The terminals: xterm.js with one colour scheme for the whole page.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const THEME = {
  background: "#0d1117", foreground: "#e6edf3", cursor: "#e6edf3", cursorAccent: "#0d1117", selectionBackground: "#264f78",
  black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
  brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364", brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#ffffff",
};

// Opens a terminal in `el` and keeps it sized to it. onSize(cols, rows) is called whenever the size changes.
export function createTerminal(el, { fontSize = 13, scrollback = 5000 } = {}) {
  const term = new Terminal({
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    fontSize, lineHeight: 1.15, cursorBlink: true, scrollback, theme: THEME,
    macOptionIsMeta: true, // Option+key reaches the program as Alt (word movement in shells, Claude Code shortcuts)
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const refit = () => { try { fit.fit(); } catch { /* not laid out yet */ } };
  refit();
  new ResizeObserver(refit).observe(el);
  return { term, refit };
}
