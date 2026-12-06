import assert from "node:assert/strict";
import { test } from "node:test";
import { FileIndex, sizeText } from "../src/files.mjs";

const file = (n) => ({ type: "file", data: new Uint8Array(n) });
const dir = { type: "dir" };
const names = (index) => index.rows().map((r) => "  ".repeat(r.depth) + r.name + (r.type === "dir" ? "/" : ""));

test("sizeText", () => {
  assert.equal(sizeText(0), "0 B");
  assert.equal(sizeText(1023), "1023 B");
  assert.equal(sizeText(1536), "1.5 KB");
  assert.equal(sizeText(5 * 1048576), "5.0 MB");
});

test("rows: folders first, then names, nested by depth", () => {
  const index = new FileIndex();
  index.load([["/b.txt", file(1)], ["/src", dir], ["/src/z.py", file(2)], ["/src/a.py", file(3)], ["/a.txt", file(4)], ["/link", { type: "symlink" }]]);
  assert.deepEqual(names(index), ["src/", "  a.py", "  z.py", "a.txt", "b.txt", "link"]);
  assert.equal(index.fileCount, 5);
  assert.equal(index.totalBytes, 10);
  assert.equal(index.rows().find((r) => r.path === "/src/z.py").size, 2);
});

test("apply: puts add and replace, dels remove a path and everything under it", () => {
  const index = new FileIndex();
  index.apply([["/src", dir], ["/src/a.py", file(1)], ["/src/sub", dir], ["/src/sub/b.py", file(1)], ["/srcx", file(1)]], []);
  index.apply([["/src/a.py", file(9)]], []);
  assert.equal(index.get("/src/a.py").size, 9);
  index.apply([], ["/src"]);
  assert.deepEqual(names(index), ["srcx"]); // "/srcx" only shares a prefix with "/src" and must stay
});

test("a rename arrives as a delete of the old path and puts under the new one", () => {
  const index = new FileIndex();
  index.apply([["/old", dir], ["/old/f", file(1)]], []);
  index.apply([["/new", dir], ["/new/f", file(1)]], ["/old"]);
  assert.deepEqual(names(index), ["new/", "  f"]);
});

test("toggle collapses a folder; heavy folders start collapsed", () => {
  const index = new FileIndex();
  index.load([["/src", dir], ["/src/a", file(1)], ["/node_modules", dir], ["/node_modules/x", file(1)], ["/.git", dir], ["/.git/HEAD", file(1)]]);
  assert.deepEqual(names(index), [".git/", "node_modules/", "src/", "  a"]);
  index.toggle("/src");
  index.toggle("/node_modules");
  assert.deepEqual(names(index), [".git/", "node_modules/", "  x", "src/"]);
  assert.equal(index.rows().find((r) => r.path === "/src").open, false);
});
