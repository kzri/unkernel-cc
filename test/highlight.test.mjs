// The colouring of the file view (src/highlight.mjs): what it marks, and what it must leave alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { grammarFor, tokenize } from "../src/highlight.mjs";

// One line's pieces as text with the classes marked: "k<def> answer():"
const show = (line) => line.map(([cls, text]) => (cls ? `${cls}<${text}>` : text)).join("");
const lines = (text, name) => tokenize(text, name).map(show);
const text = (tokens) => tokens.map((line) => line.map(([, t]) => t).join("")).join("\n");

test("the pieces of every line add up to the line", () => {
  const sources = {
    "a.py": 'def f(x):\n    """doc\n    string"""\n    return f\'{x}\' + "#no" # yes\n',
    "a.js": "const a = `one\n${two}\nthree`; // c\n/* b\nb */ let s = 'it\\'s';\n",
    "a.json": '{\n  "key": "value", "n": -1.5e3, "t": true\n}\n',
    "a.yaml": "name: x # c\n- item: 'y'\nurl: http://example.com/#a\n",
    "a.md": "# Title\n\ntext `code` more\n```js\nlet a = 1;\n```\n> quote\n",
    "a.rs": "fn f<'a>(x: &'a str) -> char { 'x' } // c\n",
    "a.toml": "[section]\nkey = \"v\" # c\n",
  };
  for (const [name, source] of Object.entries(sources)) {
    const expected = source.endsWith("\n") ? source.slice(0, -1) : source;
    assert.equal(text(tokenize(source, name)), expected, name);
  }
});

test("Python: keywords, strings with prefixes, comments, strings that span lines", () => {
  assert.deepEqual(lines('def answer():\n    return 6 * 7  # the answer\n', "main.py"), ["k<def> answer():", "    k<return> n<6> * n<7>  c<# the answer>"]);
  assert.deepEqual(lines('x = f\'{a}\' + r"\\d" + "# not a comment"', "a.py"), ['x = fs<\'{a}\'> + rs<"\\d"> + s<"# not a comment">']);
  assert.deepEqual(lines('"""one\ntwo"""\nx = 1', "a.py"), ['s<"""one>', 's<two""">', "x = n<1>"]);
  assert.deepEqual(lines("return f'{x}'", "a.py"), ["k<return> fs<'{x}'>"]);
});

test("JavaScript: template strings and block comments carry over lines; an apostrophe in a word is not a string", () => {
  assert.deepEqual(lines("const s = `a\nb`; let n = 0x1f;", "a.mjs"), ["k<const> s = s<`a>", "s<b`>; k<let> n = n<0x1f>;"]);
  assert.deepEqual(lines("/* one\ntwo */ return 1; // done", "a.js"), ["c</* one>", "c<two */> k<return> n<1>; c<// done>"]);
  assert.deepEqual(lines("<p>Don't stop</p>", "a.jsx"), ["<p>Don't stop</p>"]);
  assert.deepEqual(lines("const url = 'http://example.com'; // note", "a.ts"), ["k<const> url = s<'http://example.com'>; c<// note>"]);
});

test("names that contain a keyword or a digit stay plain", () => {
  assert.deepEqual(lines("format = 1; x2 = returned", "a.py"), ["format = n<1>; x2 = returned"]);
  assert.deepEqual(lines("int classes = v1;", "a.c"), ["k<int> classes = v1;"]);
});

test("JSON and YAML: keys are told from values", () => {
  assert.deepEqual(lines('{ "name": "x", "n": 3, "ok": true }', "a.json"), ['{ p<"name">: s<"x">, p<"n">: n<3>, p<"ok">: k<true> }']);
  assert.deepEqual(lines("name: demo # c\n  - port: 8080\nurl: http://x/#a", "a.yml"), ["p<name>: demo c<# c>", "  - p<port>: n<8080>", "p<url>: http://x/#a"]);
  assert.deepEqual(lines("[tool]\nname = \"x\"\nKEY=1", "a.toml"), ["h<[tool]>", 'p<name> = s<"x">', "p<KEY>=n<1>"]);
});

test("shell and SQL: comments need their mark, keywords of SQL in any case", () => {
  assert.deepEqual(lines('echo "a#b" $# # c\nif [ -f x ]; then exit 1; fi', "run.sh"), ['echo s<"a#b"> $# c<# c>', "k<if> [ -f x ]; k<then> k<exit> n<1>; k<fi>"]);
  assert.deepEqual(lines("SELECT a FROM t WHERE b = 'x' -- c", "q.sql"), ["k<SELECT> a k<FROM> t k<WHERE> b = s<'x'> c<-- c>"]);
});

test("Rust: a lifetime is not a string, a character is", () => {
  assert.deepEqual(lines("fn f<'a>(x: &'a str) -> char { '\\n' }", "a.rs"), ["k<fn> f<'a>(x: &'a str) -> char { s<'\\n'> }"]);
});

test("Markdown: headings, fenced code, inline code, quotes", () => {
  assert.deepEqual(lines("# Title\ntext `code` more\n```sh\nls # x\n```\n> quote", "README.md"), ["h<# Title>", "text s<`code`> more", "s<```sh>", "s<ls # x>", "s<```>", "c<> quote>"]);
});

test("files it does not know, and files too large or packed, are left plain", () => {
  assert.equal(tokenize("hello", "notes.txt"), null);
  assert.equal(tokenize("<p>x</p>", "index.html"), null);
  assert.equal(tokenize("a = 1\n".repeat(6000), "big.py"), null);
  assert.equal(tokenize(`var a=${"1+".repeat(3000)}1;`, "min.js"), null);
  assert.equal(grammarFor("/src/Makefile"), "make");
  assert.equal(grammarFor("/.env.local"), "conf");
  assert.equal(grammarFor("/a/b.TSX"), "ts");
});
