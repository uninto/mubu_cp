import { test } from "node:test";
import assert from "node:assert/strict";
import { docToMarkdown, htmlToText, markdownToOutline, richOutline } from "../src/markdown.ts";
import { renderRichText } from "../src/rich.ts";
import { renderTable } from "../src/table.ts";

test("顶层表格紧跟标题时仍与标题同级，内嵌表格和后续节点层级不变", () => {
  const rows = [["路段", "分钟"], ["栈道", "20"]];
  const table = { text: renderTable(rows) };
  const md = docToMarkdown("记录", [{ text: "前文", children: [table] }, table, { text: "后文" }]);
  const top = markdownToOutline(md)[0].children;
  assert.equal(top.length, 3);
  assert.deepEqual(top[0].children[0].table, rows);
  assert.deepEqual(top[1].table, rows);
  assert.equal(top[2].text, "后文");
});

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
    "# T\n\n## \n  - 第一行\n    第二行\n");
});

test("顶层多行节点写回时保留正文、描述与子节点", () => {
  const markdown = docToMarkdown("T", [{
    text: '<span class="bold">第一行\n第二行</span>',
    note: "<span>备注</span>",
    children: [{ text: "子节点" }],
  }]);
  assert.deepEqual(markdownToOutline(markdown)[0].children, [{
    text: "**第一行\n第二行**",
    note: "备注",
    children: [{ text: "子节点", children: [] }],
  }]);
});

test("正文续行的列表和引用标记不会抢占真正的子节点或备注", () => {
  const text = "第一行\n&gt; 正文引用\n- 正文列表\n2. 正文序号\n  后文";
  const markdown = docToMarkdown("T", [{
    text: "<span>" + text + "</span>",
    note: "真正的备注",
    children: [{ text: "真正的子节点" }],
  }]);
  const [node] = markdownToOutline(markdown)[0].children;
  assert.equal(htmlToText(renderRichText(node.text, () => assert.fail("没有关联"))), htmlToText(text));
  assert.equal(node.note, "真正的备注");
  assert.deepEqual(node.children, [{ text: "真正的子节点", children: [] }]);
});

test("正文里类似表格的续行仍写回正文", () => {
  const top = "前文\n| A | B |\n| --- | --- |\n| X | Y |";
  const nested = "子节点正文\nA | B\n--- | ---\nX | Y";
  const markdown = docToMarkdown("T", [{ text: top, children: [{ text: nested }] }]);
  assert.deepEqual(markdownToOutline(markdown)[0].children, [{
    text: top, children: [{ text: nested, children: [] }],
  }]);
});

test("多行行内代码里的标题、列表、围栏和反斜杠仍留在原节点", () => {
  const text = '<span class="codespan">开始\n# 标题\n* 列表\n~~~\n\\* 字面值\n结束</span>';
  const markdown = docToMarkdown("T", [{ text, children: [{ text }] }]);
  const [node] = richOutline(markdownToOutline(markdown))[0].children!;
  assert.equal(node.children?.length, 1);
  assert.equal(node.children?.[0].children?.length, 0);
  for (const item of [node, node.children![0]]) {
    assert.equal(renderRichText(item.text, () => assert.fail("没有关联")), text);
  }
});

test("多行行内代码包含不同长度的反引号也不吞掉同级节点和后续章节", () => {
  for (const body of ["第一行\n包含``符号", "开头\n`单`和``双``"]) {
    const text = `<span class="codespan">${body}</span>`;
    const markdown = docToMarkdown("T", [{ text, children: [{ text }, { text: "同级" }] }, { text: "后续" }]);
    const [root] = richOutline(markdownToOutline(markdown));
    assert.equal(root.children?.[1]?.text, "后续");
    const node = root.children![0];
    assert.equal(node.children?.[1]?.text, "同级");
    for (const item of [node, node.children![0]]) {
      assert.equal(item.rich, true);
      assert.equal(renderRichText(item.text, () => assert.fail("没有关联")), text);
    }
  }
});

test("行内代码末尾换行后保留格式和原文", () => {
  for (const body of ["第一行\n包含``符号\n", "首行\n```示例\n\n", "第一行\n包含``符号\n   "]) {
    const text = `<span class="codespan">${body}</span>`;
    const markdown = docToMarkdown("T", [{ text, children: [{ text, note: "说明" }, { text: "同级" }] }]);
    const [node] = richOutline(markdownToOutline(markdown))[0].children!;
    assert.equal(node.children![1].text, "同级");
    assert.equal(node.children![0].note, "说明");
    for (const item of [node, node.children![0]]) {
      assert.equal(item.rich, true);
      assert.equal(renderRichText(item.text, () => assert.fail("没有关联")), text);
    }
  }
});

test("无正文的待办和备注节点单独输出，描述写回原节点", () => {
  const markdown = docToMarkdown("T", [{ taskStatus: 2, note: "已核对" }, { note: "说明" }]);
  assert.deepEqual(markdownToOutline(markdown)[0].children, [
    { text: "[x]", note: "已核对", children: [] },
    { text: "", note: "说明", children: [] },
  ]);
});

test("待办日期按本机公历读出四位年份", () => {
  const date = new Date("0000-02-29T00:00:00");
  assert.match(docToMarkdown("T", [{ taskStatus: 1, deadline: date.getTime() / 1000, deadlineType: "date" }]),
    /\{due:0000-02-29\}/);
});

test("docToMarkdown：空文本节点有子节点时输出空条目，子节点仍挂在它下面", () => {
  assert.equal(docToMarkdown("T", [{ text: "<span> </span>", children: [{ text: "子" }] }]),
    "# T\n\n## \n  - 子\n");
  assert.equal(docToMarkdown("T", [{ text: "<span> </span>" }]), "# T\n\n", "没有子节点的空节点仍不输出");
});

test("正文像分隔线的子节点读出再写回仍是独立子节点", () => {
  for (const text of ["---", "- -", "- - -", "-- -"]) {
    const markdown = docToMarkdown("T", [{ text: "<span>p</span>", children: [{ text: `<span>${text}</span>` }, { text: "<span>q</span>" }] }]);
    const [parent] = markdownToOutline(markdown)[0].children;
    assert.equal(parent.text, "p", markdown);
    const plain = (child: { text: string }) => htmlToText(renderRichText(child.text, () => assert.fail("没有关联")));
    assert.deepEqual(parent.children.map(plain), [text, "q"], markdown);
  }
});

test("备注是无法转换的表格时只显示警告，不影响整篇读取", () => {
  const markdown = docToMarkdown("T", [{ text: "<span>正文</span>", note: '<div class="table-container"><table class="auto-table"><thead><tr><th colspan="2"><span class="edit-area">x</span></th></tr></thead><tbody></tbody></table></div>' }]);
  assert.match(markdown, /## 正文\n  > ⚠ 幕布表格结构无效/);
});

test("文字以感叹号结尾、紧跟链接时，读出再写回仍是感叹号加链接，不会变成图片", () => {
  const noMention = () => assert.fail("没有关联");
  for (const href of ["https://x.com/", "https://document-image.imubu.com/a.png"]) {
    const md = docToMarkdown("T", [{ text: `<span>Look!</span><a href="${href}">here</a>` }]).replace(/^# T\n+/, "");
    const [item] = richOutline(markdownToOutline(md));
    assert.equal(item.images, undefined, md);
    const html = renderRichText(item.text, noMention);
    assert.equal(htmlToText(html), "Look!here");
    assert.ok(html.includes(`href="${href}"`), html);
  }
});

test("空文字节点下的子节点读出再写回，仍挂在空节点下", () => {
  const md = docToMarkdown("T", [
    { id: "A", text: "<span>A</span>", children: [{ id: "a1", text: "<span>a1</span>" }] },
    { id: "B", text: "", children: [{ id: "o", text: "<span>orphan</span>" }] },
    { id: "C", text: "<span>C</span>", children: [{ id: "b1", text: "<span>b1</span>" }, { id: "E", text: " ", children: [{ id: "d", text: "<span>deep</span>" }] }] },
  ]).replace(/^# T\n+/, "");
  const shape = (nodes: { text: string; children: unknown[] }[]): unknown =>
    nodes.map(node => [node.text, shape(node.children as never)]);
  assert.deepEqual(shape(markdownToOutline(md)), [
    ["A", [["a1", []]]], ["", [["orphan", []]]], ["C", [["b1", []], ["", [["deep", []]]]]],
  ]);
});

test("网址里有空白的链接读出再写回仍是链接，空白编码为 %20", () => {
  const md = docToMarkdown("T", [{ text: '<a href="https://a.com/a b">x</a>' }]).replace(/^# T\n+/, "");
  const [item] = richOutline(markdownToOutline(md));
  const html = renderRichText(item.text, () => assert.fail("没有关联"));
  assert.ok(html.includes('href="https://a.com/a%20b"'), html);
  assert.equal(htmlToText(html), "x");
});

test("旧数据里写入语法不支持的标题级别（如 heading 4）读出时不输出标记，免得写回成字面文字", () => {
  const md = docToMarkdown("T", [{ text: "<span>旧四级</span>", heading: 4 }, { text: "<span>三级</span>", heading: 3 }]);
  assert.equal(md, "# T\n\n## 旧四级\n## {h3} 三级\n");
});
