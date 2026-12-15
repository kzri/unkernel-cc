import assert from "node:assert/strict";
import { test } from "node:test";
import { clipboardText, linkTarget, tabTitle } from "../src/osc.mjs";

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

test("clipboardText: the text a program asks to put on the clipboard", () => {
  assert.equal(clipboardText(`c;${b64("hello")}`), "hello");
  assert.equal(clipboardText(`;${b64("no target named")}`), "no target named");
  assert.equal(clipboardText(`pc;${b64("日本語 and émoji 🙂")}`), "日本語 and émoji 🙂");
  assert.equal(clipboardText(`c;${b64("two\nlines\n")}`), "two\nlines\n");
});

test("clipboardText: reading the clipboard is never answered, and junk is ignored", () => {
  assert.equal(clipboardText("c;?"), null);          // a request to read it
  assert.equal(clipboardText("c;"), null);           // a request to clear it
  assert.equal(clipboardText("c"), null);
  assert.equal(clipboardText(""), null);
  assert.equal(clipboardText("c;not base64!"), null);
  assert.equal(clipboardText(`c;${Buffer.from([0xff, 0xfe, 0xfd]).toString("base64")}`), null); // not text
  assert.equal(clipboardText(`c;${"A".repeat((1 << 20) + 4)}`), null);                              // too large
});

test("linkTarget: only web addresses can be opened from terminal output", () => {
  assert.equal(linkTarget("https://example.com/docs?a=1#top"), "https://example.com/docs?a=1#top");
  assert.equal(linkTarget("http://localhost:3000"), "http://localhost:3000/");
  assert.equal(linkTarget("HTTPS://Example.com/a b"), "https://example.com/a%20b");
  for (const uri of ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "blob:null/1", "vbscript:x", "about:blank", "mailto:a@example.com", "not a url", ""]) {
    assert.equal(linkTarget(uri), null, uri);
  }
});

test("tabTitle: a program's window title becomes the tab's", () => {
  assert.equal(tabTitle("\u2733 Fix the parser"), "\u2733 Fix the parser \u00b7 unkernel-cc");
  assert.equal(tabTitle(""), "unkernel-cc");
  assert.equal(tabTitle(undefined), "unkernel-cc");
  assert.equal(tabTitle("unkernel-cc"), "unkernel-cc");
  assert.equal(tabTitle("a\x07b\nc\x1b[31m"), "a b c [31m \u00b7 unkernel-cc");
  assert.equal(tabTitle("x".repeat(200)), `${"x".repeat(80)} \u00b7 unkernel-cc`);
});
