import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRichPrefix, renderRichText } from "../src/rich.ts";
import { markdownToOutline, richOutline } from "../src/markdown.ts";

test("Markdown 写入的节点启用格式，代码块保持原样", () => {
  const [code, item] = richOutline(markdownToOutline("```\n**x**\n```\n- **y**"));
  assert.equal(code.rich, false);
  assert.equal(item.rich, true);
});

// 期望的 HTML 取自幕布网页编辑器实际保存的节点数据
const noMention = () => { throw new Error("不应解析关联"); };

test("行内格式转成幕布的 span class", () => {
  assert.equal(
    renderRichText("a **粗** *斜* ~~删~~ `码` [=空=] <u>下</u> ==亮==", noMention),
    '<span>a </span><span class="bold">粗</span><span> </span><span class="italic">斜</span><span> </span>'
      + '<span class="strikethrough">删</span><span> </span><span class="codespan">码</span><span> </span>'
      + '<span class="mask">空</span><span> </span><span class="underline">下</span><span> </span>'
      + '<span class="highlight-yellow">亮</span>',
  );
});

test("文字颜色只认幕布支持的 5 种", () => {
  assert.equal(renderRichText("{red}红{/red}", noMention), '<span class="text-color-red">红</span>');
  assert.equal(renderRichText("{pink}粉{/pink}", noMention), "<span>{pink}粉{/pink}</span>");
});

test("链接只接受 http(s)，并转义属性", () => {
  assert.equal(
    renderRichText('[文档](https://a.com/?q="x"&y=1)', noMention).replace(/data-id="[^"]+"/, 'data-id="ID"'),
    '<a class="content-link" data-id="ID" target="_blank" spellcheck="false" rel="noreferrer" '
      + 'href="https://a.com/?q=&quot;x&quot;&amp;y=1"><span class="content-link-text">文档</span></a>',
  );
  assert.throws(() => renderRichText("[x](javascript:alert(1))", noMention), /http/);
});

test("普通文字转义 HTML，换行保留为 \\n（幕布网页会丢掉 <br>）", () => {
  assert.equal(renderRichText("<b>&\r\n第二行", noMention), "<span>&lt;b&gt;&amp;\n第二行</span>");
});

test("关联按目标节点生成 node-mention", () => {
  const html = renderRichText("见 [[标题一]]", (label) => ({ docId: "D1", nodeId: "N1", label }));
  assert.match(html, /^<span>见 <\/span><span class="node-mention" id="[\w-]{10}" spellcheck="false" contenteditable="false" data-doc="D1" data-node="N1" data-text="([^"]+)"><span>标题一<\/span><\/span>$/);
  const dataText = html.match(/data-text="([^"]+)"/)![1];
  assert.deepEqual(JSON.parse(decodeURIComponent(dataText)), [{ type: 1, text: "标题一", style: {} }]);
});

test("没有格式语法时与纯文本写法一致", () => {
  assert.equal(renderRichText("普通 * 星号", noMention), "<span>普通 * 星号</span>");
});

test("开头的标记转成标题、图标、待办，顺序不限", () => {
  assert.deepEqual(parseRichPrefix("{h2} {emoji:💡} [x] 内容"), { text: "内容", heading: 2, emoji: "💡", taskStatus: 2 });
  assert.deepEqual(parseRichPrefix("[ ] 待办"), { text: "待办", taskStatus: 1 });
  assert.deepEqual(parseRichPrefix("普通 {h1}"), { text: "普通 {h1}" });
});
