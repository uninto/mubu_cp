import { test } from "node:test";
import assert from "node:assert/strict";
import { pageText, searchExcerpt } from "../src/format.ts";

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

test("硬截断避开 Unicode 代理对，下一页按原文偏移继续读", () => {
  assert.deepEqual(readAll("a🌞b", 2), ["a", "🌞", "b"]);
  assert.deepEqual(readAll("🌞b", 1), ["🌞", "b"]);
  assert.throws(() => pageText("a🌞b", 2, 2), /字符中间/);
});

test("offset 非法时报错", () => {
  assert.throws(() => pageText("abc", -1, 10), /非负整数/);
  assert.throws(() => pageText("abc", 1.5, 10), /非负整数/);
  assert.throws(() => pageText("abc", 3, 10), /超出文档长度/);
});

test("搜索摘要跳过无法转换的表格节点，不让整次搜索失败", () => {
  assert.equal(searchExcerpt({ nodes: [{ text: '<div class="table-container"><table class="auto-table"><thead><tr><th colspan="2"><span class="edit-area">x</span></th></tr></thead><tbody></tbody></table></div>' }, { text: "<span>命中内容</span>" }] }, ["命中"]), "命中内容");
});

test("优先返回摘要或首段命中，每个节点只读一次，未命中时回退到首段", () => {
  for (const [snippet, term, expected] of [
    ["摘要命中", "命中", "摘要命中"],
    ["摘要", "命中", "正文命中"],
    [undefined, "缺失", "正文命中"],
  ] as const) {
    const reads: string[] = [];
    const values = ["正文命中", "后续命中"];
    const nodes = values.map(value => ({ get text() { reads.push(value); return value; } }));
    assert.equal(searchExcerpt({ snippet, nodes }, [term]), expected);
    assert.deepEqual(reads, values);
  }
});

test("搜索跳过稀疏数组的空位，仍能找到后续节点", () => {
  const nodes: { text: string }[] = [];
  nodes[2] = { text: "后段命中" };
  assert.equal(searchExcerpt({ nodes }, ["命中"]), "后段命中");
});

test("摘要或首个节点命中时不能掩盖损坏的搜索结果", () => {
  for (const nodes of [
    {}, [null], [0], [false], ["正文"], [[]], [{ text: 123 }], [{ text: false }],
    [{ text: "命中" }, { text: 0 }], [{ text: "命中" }, null],
  ]) {
    const invalid = nodes as { text: string }[];
    assert.throws(() => searchExcerpt({ snippet: "命中", nodes: invalid }, ["命中"]), TypeError);
    assert.throws(() => searchExcerpt({ nodes: invalid }, ["命中"]), TypeError);
  }
  for (const snippet of [false, 0, {}]) {
    assert.throws(() => searchExcerpt({ snippet: snippet as string }, ["命中"]), TypeError);
  }
  assert.equal(searchExcerpt({ nodes: [{}, { text: "" }, { text: "命中" }] }, ["命中"]), "命中");
});

test("搜索摘要在小写后变长的字符后面仍截到命中词附近", () => {
  const excerpt = searchExcerpt({ snippet: "İ".repeat(47) + " Target here" }, ["target"]);
  assert.match(excerpt, /^…İ+ Target here$/, "保留原文大小写");
  assert.match(searchExcerpt({ snippet: "价格 (1+1) 元" }, ["(1+1)"]), /\(1\+1\)/, "正则特殊字符按字面查找");
});

test("搜索摘要在命中词两侧和无命中时都保留完整的 Unicode 字符", () => {
  const left = "🌞" + "甲".repeat(31) + "目标";
  const right = "目标" + "乙".repeat(97) + "🌞";
  assert.equal(searchExcerpt({ snippet: left }, ["目标"]), left);
  assert.equal(searchExcerpt({ snippet: right }, ["目标"]), right);
  assert.equal(searchExcerpt({ snippet: right }, ["缺失"]), right);
});
