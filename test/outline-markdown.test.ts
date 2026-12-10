import { test } from "node:test";
import assert from "node:assert/strict";
import { docToMarkdown, htmlToText } from "../src/markdown.ts";

test("htmlToText 去掉标签，换行标签和段落边界转成换行", () => {
  assert.equal(htmlToText("<span>a<br>b<br/>c</span>"), "a\nb\nc");
  assert.equal(htmlToText("<p>一</p><p class='x'>二</p>"), "一\n二");
  assert.equal(htmlToText("<b>粗</b><i>斜</i>"), "粗斜");
});

test("htmlToText 把幕布公式还原成 $LaTeX$，并去掉占位的零宽空格", () => {
  // 幕布原始数据：公式存在 data-raw（URL 编码），可见内容只有零宽空格
  assert.equal(
    htmlToText('<span class="bold">上标，如</span><span class="bold formula" data-raw="x%5E%7B2%7D" contenteditable="false">​​​</span>'),
    "上标，如$x^{2}$",
  );
  assert.equal(htmlToText('<span>正负号：</span><span class=" formula" data-raw="%5Cpm">​</span>'), "正负号：$\\pm$");
  // 编码损坏时保留原始值，不抛错
  assert.equal(htmlToText('<span class="formula" data-raw="%E0%A4%A">​</span>'), "$%E0%A4%A$");
  assert.equal(htmlToText("a​b"), "ab");
});

test("htmlToText 解码命名、十进制、十六进制实体，非法码点原样保留", () => {
  assert.equal(htmlToText("&lt;a&gt; &amp; &quot;q&quot; &apos;s&#39;&NBSP;x"), "<a> & \"q\" 's' x");
  assert.equal(htmlToText("&#20013;&#x6587;&#x1F600;"), "中文😀");
  assert.equal(htmlToText("&#x110000;"), "&#x110000;");
  // 先解码一次即止，不会把 &amp;lt; 二次解码成 <
  assert.equal(htmlToText("&amp;lt;"), "&lt;");
});

test("htmlToText 对空值返回空字符串", () => {
  assert.equal(htmlToText(undefined), "");
  assert.equal(htmlToText(""), "");
});

test("docToMarkdown：标题一级，顶层节点二级标题，子节点按层缩进为列表", () => {
  const nodes = [
    { text: "<span>顶层</span>", children: [
      { text: "子", children: [{ text: "孙" }] },
    ] },
    { text: "第二个" },
  ];
  assert.equal(docToMarkdown("文档", nodes), "# 文档\n\n## 顶层\n  - 子\n    - 孙\n## 第二个\n");
});

test("docToMarkdown：无标题时用 Untitled，空文档只有标题", () => {
  assert.equal(docToMarkdown("", []), "# Untitled\n\n");
});

test("docToMarkdown：待办状态渲染为复选框，备注渲染为引用", () => {
  const nodes = [{ text: "任务", taskStatus: 1, children: [
    { text: "完成", taskStatus: 2, note: "<span>备注1<br>备注2</span>" },
  ] }];
  assert.equal(docToMarkdown("T", nodes), "# T\n\n## [ ] 任务\n  - [x] 完成\n    > 备注1\n    > 备注2\n");
});

test("docToMarkdown：多行文本续行缩进到节点下", () => {
  assert.equal(docToMarkdown("T", [{ text: "", children: [{ text: "第一行<br>第二行" }] }]),
    "# T\n\n  - 第一行\n    第二行\n");
});

test("docToMarkdown：空文本节点不输出自身，但保留子节点", () => {
  assert.equal(docToMarkdown("T", [{ text: "<span> </span>", children: [{ text: "子" }] }]),
    "# T\n\n  - 子\n");
});
