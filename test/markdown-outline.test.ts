import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownToOutline } from "../src/markdown.ts";

type Node = { text: string; code?: true; children: Node[] };
const n = (text: string, ...children: Node[]): Node => ({ text, children });
const code = (text: string): Node => ({ text, code: true, children: [] });

test("标题按级别嵌套，同级或更高级标题结束上一节", () => {
  assert.deepEqual(markdownToOutline("# A\n## B\n### C\n## D\n# E"), [
    n("A", n("B", n("C")), n("D")),
    n("E"),
  ]);
});

test("标题去掉结尾的 # 号，空标题保留为空节点", () => {
  assert.deepEqual(markdownToOutline("## 标题 ##\n#"), [n("标题"), n("")]);
});

test("列表按缩进嵌套，并挂在所属标题下", () => {
  assert.deepEqual(markdownToOutline("# T\n- a\n  - b\n    - c\n- d"), [
    n("T", n("a", n("b", n("c"))), n("d")),
  ]);
});

test("支持 * + 和有序列表标记", () => {
  assert.deepEqual(markdownToOutline("* a\n+ b\n1. c\n2) d"), [n("a"), n("b"), n("c"), n("d")]);
});

test("Tab 缩进按 4 列计算", () => {
  assert.deepEqual(markdownToOutline("- a\n\t- b"), [n("a", n("b"))]);
});

test("连续段落行合并为一个节点，空行分段", () => {
  assert.deepEqual(markdownToOutline("第一行\n第二行\n\n第三段"), [n("第一行\n第二行"), n("第三段")]);
});

test("列表项的续行并入该列表项", () => {
  assert.deepEqual(markdownToOutline("- a\n  续行"), [n("a\n续行")]);
});

test("表格在退出列表缩进时结束", () => {
  const [parent, next] = markdownToOutline("- 父\n  | 甲 | 乙 |\n  | --- | --- |\n外层 | 正文");
  assert.deepEqual(parent.children[0].table, [["甲", "乙"]]);
  assert.equal(next.text, "外层 | 正文");
});

test("表格支持省略边缘竖线，转义竖线保留在原列", () => {
  const md = "名称 | 价格\n--- | ---\n红\\|绿 | 2\n蓝 | 3\n\n后文";
  const [table, ...rest] = markdownToOutline(md);
  assert.deepEqual(table.table, [["名称", "价格"], ["红|绿", "2"], ["蓝", "3"]]);
  assert.deepEqual(rest, [n("后文")]);
});

test("表格后的列表、标题、引用和围栏仍是独立块", () => {
  const table = "名称 | 价格\n--- | ---\n茶 | 2\n";
  for (const [block, expected] of [
    ["- 清单 | 次日", n("清单 | 次日")],
    ["## 标题 | 后文", n("标题 | 后文")],
    ["> 引用 | 后文", n("引用 | 后文")],
    ["```sh | x\nprintf x\n```", code("printf x")],
  ] as const) {
    const [grid, ...rest] = markdownToOutline(table + block);
    assert.deepEqual(grid.table, [["名称", "价格"], ["茶", "2"]]);
    assert.deepEqual(rest, [expected]);
  }
});

test("表格保留空列、行内代码竖线及嵌套关系", () => {
  const [parent] = markdownToOutline("- 路线\n  | 名称 | 距离 |\n  | :--- | ---: |\n  | `a|b` | |\n  | 路段 | 3 |\n  - 后续");
  assert.deepEqual(parent.children[0].table, [["名称", "距离"], ["`a|b`", ""], ["路段", "3"]]);
  assert.equal(parent.children[1].text, "后续");
});

test("分隔线不被当作列表项，原样保留为文本节点", () => {
  assert.deepEqual(markdownToOutline("a\n\n---\n\n* * *"), [n("a"), n("---"), n("* * *")]);
});

test("代码块去掉围栏和语言标记，正文成为一个节点，内部的 # 和 - 不解析，保留原换行", () => {
  const md = "```js\r\n# 不是标题\r\n- 不是列表\r\n```\r\n后文";
  assert.deepEqual(markdownToOutline(md), [
    code("# 不是标题\r\n- 不是列表"),
    n("后文"),
  ]);
});

test("列表项里的代码块挂在该列表层级，去掉列表缩进，保留代码自身缩进", () => {
  assert.deepEqual(markdownToOutline("- a\n  - ```\n    x\n      y\n    ```"), [n("a", code("x\n  y"))]);
});

test("空输入返回空大纲", () => {
  assert.deepEqual(markdownToOutline(""), []);
  assert.deepEqual(markdownToOutline("\n  \n"), []);
});


test("多行顶层节点首行保留行尾空白和行内代码里的 #，单行标题仍去掉结尾的 #", async () => {
  const { docToMarkdown } = await import("../src/markdown.ts");
  for (const [html, text] of [["<span>a  \nb</span>", "a  \nb"], ['<span class="codespan">echo #\nls</span>', "`echo #\nls`"]]) {
    assert.equal(markdownToOutline(docToMarkdown("T", [{ id: "x", text: html }]))[0].children[0].text, text);
  }
  assert.deepEqual(markdownToOutline("## 标题 ##"), [n("标题")]);
  // 手写的结尾 # 在有续行时同样去掉
  assert.equal(markdownToOutline("## Title ##\n  more")[0].text, "Title\nmore");
});
