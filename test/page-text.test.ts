import { test } from "node:test";
import assert from "node:assert/strict";
import { pageText } from "../src/format.ts";

const NOTICE = /\n…（已截断，共 (\d+) 字符，用 offset=(\d+) 继续读取）$/;

// 按返回的 offset 一页页读完，返回每页正文
function readAll(text: string, size: number): string[] {
  const pages: string[] = [];
  let offset = 0;
  for (;;) {
    const result = pageText(text, offset, size);
    const notice = result.match(NOTICE);
    pages.push(notice ? result.slice(0, notice.index) : result);
    if (!notice) return pages;
    assert.equal(Number(notice[1]), text.length);
    offset = Number(notice[2]);
  }
}

test("不超过页大小时原样返回，不带截断提示", () => {
  assert.equal(pageText("a\nb\n", 0, 10), "a\nb\n");
  assert.equal(pageText("", 0, 10), "");
});

test("超长时在换行处截断，每页不超过页大小，按 offset 续读能完整拼回原文", () => {
  const text = Array.from({ length: 50 }, (_, i) => `第 ${i} 行内容`).join("\n");
  const pages = readAll(text, 40);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(""), text);
  for (const page of pages.slice(0, -1)) {
    assert.ok(page.length <= 40);
    assert.ok(page.endsWith("\n"), "非末页应在行尾截断");
  }
});

test("单行超过页大小时按页大小硬截断，续读仍能拼回原文", () => {
  const text = "x".repeat(25) + "\nshort";
  const pages = readAll(text, 10);
  assert.deepEqual(pages.slice(0, 2), ["x".repeat(10), "x".repeat(10)]);
  assert.equal(pages.join(""), text);
});

test("offset 非法时报错", () => {
  assert.throws(() => pageText("abc", -1, 10), /非负整数/);
  assert.throws(() => pageText("abc", 1.5, 10), /非负整数/);
  assert.throws(() => pageText("abc", 3, 10), /超出文档长度/);
});
