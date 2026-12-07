// Colouring for the file view: comments, strings, numbers, keywords and keys of the common languages. It is not a
// parser. It goes through a file line by line, carries what stays open across lines (a block comment, a
// multi-line string) and leaves plain whatever it is not sure of. No DOM here.
//   tokenize(text, name) -> one array per line of [class, text] pieces ("" = plain), or null: show the file plain.
// Classes: c comment, s string, n number, k keyword, p key or property, h heading.

const words = (s) => new Set(s.split(" "));
const C_BLOCK = ["/*", "*/"];
const JS = "async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield true false null undefined";
const GRAMMARS = {
  js: { line: ["//"], block: C_BLOCK, quotes: `"'`, multi: ["`"], words: words(JS) },
  ts: { line: ["//"], block: C_BLOCK, quotes: `"'`, multi: ["`"], words: words(JS + " interface type enum implements namespace declare readonly public private protected abstract as satisfies keyof infer never unknown any") },
  py: { line: ["#"], quotes: `"'`, multi: ['"""', "'''"], prefix: /^[rbfu]{1,2}$/i, words: words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case True False None self") },
  sh: { line: ["#"], spaced: true, quotes: `"'`, words: words("if then else elif fi for while until do done case esac in function select return exit export local readonly declare unset set shift source") },
  c: { line: ["//"], block: C_BLOCK, quotes: `"'`, words: words("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false NULL nullptr class namespace template typename public private protected virtual override using new delete this throw try catch constexpr") },
  go: { line: ["//"], block: C_BLOCK, quotes: `"'`, multi: ["`"], words: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil") },
  rs: { line: ["//"], block: C_BLOCK, quotes: `"`, chars: true, words: words("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while") },
  java: { line: ["//"], block: C_BLOCK, quotes: `"'`, words: words("abstract boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws try void volatile while true false null var fun val when is object override data sealed func let guard defer protocol extension struct init self nil") },
  rb: { line: ["#"], spaced: true, quotes: `"'`, words: words("def end if elsif else unless while until for in do return class module begin rescue ensure yield then case when nil true false self require and or not") },
  php: { line: ["//", "#"], block: C_BLOCK, quotes: `"'`, words: words("abstract and array as break case catch class clone const continue declare default do echo else elseif extends final finally fn for foreach function global if implements include instanceof interface namespace new or private protected public require return static switch throw trait try use var while true false null") },
  css: { block: C_BLOCK, quotes: `"'`, words: new Set() },
  sql: { line: ["--"], block: C_BLOCK, quotes: `'`, fold: true, words: words("select from where insert into values update set delete create table index view drop alter add column join left right inner outer full cross on group by order having limit offset as and or not null is in like between distinct union all primary key foreign references default unique check constraint begin commit rollback case when then else end exists") },
  json: { quotes: `"`, keys: "colon", words: words("true false null") },
  yaml: { line: ["#"], spaced: true, quotes: `"'`, keys: "yaml", words: words("true false null yes no on off") },
  conf: { line: ["#", ";"], spaced: true, quotes: `"'`, keys: "equals", words: words("true false") },
  make: { line: ["#"], spaced: true, quotes: `"'`, words: new Set() },
};
const BY_EXT = {
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "ts", tsx: "ts", py: "py", sh: "sh", bash: "sh", zsh: "sh", fish: "sh",
  c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", go: "go", rs: "rs", java: "java", kt: "java", swift: "java", rb: "rb", php: "php",
  css: "css", scss: "css", sql: "sql", json: "json", jsonl: "json", yaml: "yaml", yml: "yaml", toml: "conf", ini: "conf", cfg: "conf", conf: "conf", env: "conf",
  md: "md", markdown: "md",
};
const BY_NAME = { makefile: "make", dockerfile: "make", gemfile: "rb", rakefile: "rb" };

const MAX_CHARS = 200_000, MAX_LINES = 5000, MAX_LINE = 4000; // beyond this the file is shown plain: colour is not worth the wait
const WORD = /[A-Za-z0-9_$]/;
const NUMBER = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/;
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*/;

export function grammarFor(name) {
  const base = name.split("/").pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  return BY_NAME[base] ?? (dot > 0 ? BY_EXT[base.slice(dot + 1)] : undefined) ?? (base.startsWith(".env") ? "conf" : null);
}

export function tokenize(text, name) {
  const kind = grammarFor(name);
  if (!kind || text.length > MAX_CHARS) return null;
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop(); // a final newline does not start another line
  if (lines.length > MAX_LINES || lines.some((line) => line.length > MAX_LINE)) return null; // long lines: packed code, not for reading
  if (kind === "md") return markdown(lines);
  const g = GRAMMARS[kind];
  const state = { open: null }; // what a line left open: { end, cls }
  return lines.map((line) => scan(line, g, state));
}

function scan(text, g, state) {
  const out = [];
  let plain = 0; // where the plain text not yet put out starts
  const put = (cls, from, to) => { if (to > from) out.push([cls, text.slice(from, to)]); };
  const take = (cls, from, to) => { put("", plain, from); put(cls, from, to); plain = to; return to; };
  let i = 0;
  if (state.open) {
    const end = text.indexOf(state.open.end);
    if (end < 0) { put(state.open.cls, 0, text.length); return out; }
    i = take(state.open.cls, 0, end + state.open.end.length);
    state.open = null;
  }
  // Keys at the start of a line: `name:` in YAML, `name =` in TOML and the like, `[section]`
  if (i === 0 && g.keys === "yaml") {
    const m = /^(\s*(?:-\s+)*)([A-Za-z0-9_.\/-]+)(?=\s*:(?:\s|$))/.exec(text);
    if (m) i = take("p", m[1].length, m[0].length);
  } else if (i === 0 && g.keys === "equals") {
    const section = /^\s*\[[^\]]*\]\s*$/.test(text);
    const m = section ? null : /^(\s*)([A-Za-z0-9_.-]+)(?=\s*=)/.exec(text);
    if (section) i = take("h", 0, text.length);
    else if (m) i = take("p", m[1].length, m[0].length);
  }
  while (i < text.length) {
    const ch = text[i], before = i > 0 ? text[i - 1] : "";
    // A string that may run over lines, or a block comment
    const multi = g.multi?.find((q) => text.startsWith(q, i));
    const block = !multi && g.block && text.startsWith(g.block[0], i) ? g.block : null;
    if (multi || block) {
      const [open, close, cls] = multi ? [multi, multi, "s"] : [block[0], block[1], "c"];
      const end = text.indexOf(close, i + open.length);
      if (end < 0) { take(cls, i, text.length); state.open = { end: close, cls }; return out; }
      i = take(cls, i, end + close.length);
      continue;
    }
    // A comment to the end of the line
    if (g.line?.some((mark) => text.startsWith(mark, i)) && (!g.spaced || i === 0 || /\s/.test(before))) { take("c", i, text.length); return out; }
    // A string on one line. An apostrophe right after a word is not one (don't), a Python prefix (f'...') aside.
    if (g.quotes?.includes(ch) && !(ch === "'" && WORD.test(before) && !isPrefix(text, i, g))) {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
      const end = Math.min(text.length, j + 1);
      let k = end;
      while (text[k] === " " || text[k] === "\t") k++;
      i = take(g.keys === "colon" && text[k] === ":" ? "p" : "s", i, end); // followed by a colon: a JSON key
      continue;
    }
    if (g.chars && ch === "'") { // Rust: 'x' is a character, 'a alone a lifetime
      const m = /^'(?:\\.[^']{0,8}|[^\\'])'/.exec(text.slice(i, i + 14));
      if (m) { i = take("s", i, i + m[0].length); continue; }
    }
    if (!WORD.test(before)) {
      const rest = text.slice(i, i + 64);
      const number = /\d/.test(ch) ? NUMBER.exec(rest) : null;
      if (number) { i = take("n", i, i + number[0].length); continue; }
      const ident = IDENT.exec(rest);
      if (ident) {
        const word = ident[0].length === rest.length ? IDENT.exec(text.slice(i))[0] : ident[0]; // a very long name: read it whole
        if (g.words.has(g.fold ? word.toLowerCase() : word)) take("k", i, i + word.length);
        i += word.length;
        continue;
      }
    }
    i++;
  }
  put("", plain, text.length);
  return out;
}

// Is the word that ends right before position i a string prefix of this language (Python's r, b, f, u)?
function isPrefix(text, i, g) {
  if (!g.prefix) return false;
  let from = i;
  while (from > 0 && WORD.test(text[from - 1])) from--;
  return i - from <= 2 && g.prefix.test(text.slice(from, i));
}

// Markdown: headings, quoted lines, code between fences and `inline code`.
function markdown(lines) {
  let fence = null;
  return lines.map((line) => {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (fence) { if (mark?.startsWith(fence)) fence = null; return line ? [["s", line]] : []; }
    if (mark) { fence = mark; return [["s", line]]; }
    if (/^\s{0,3}#{1,6}\s/.test(line)) return [["h", line]];
    if (/^\s{0,3}>/.test(line)) return [["c", line]];
    const out = [];
    let at = 0;
    for (const m of line.matchAll(/`[^`\n]+`/g)) {
      if (m.index > at) out.push(["", line.slice(at, m.index)]);
      out.push(["s", m[0]]);
      at = m.index + m[0].length;
    }
    if (at < line.length) out.push(["", line.slice(at)]);
    return out;
  });
}
