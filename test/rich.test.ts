import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineCodeSpans, parseRichPrefix, renderRichText } from "../src/rich.ts";
import { htmlToRich, splitImages } from "../src/markdown.ts";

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
  assert.equal(renderRichText("海岸 🌅 & 山顶 > 路标\r\n第二行", noMention), "<span>海岸 🌅 &amp; 山顶 &gt; 路标\n第二行</span>");
});

test("关联按目标节点生成 node-mention", () => {
  const html = renderRichText("见 [[标题一]]", (label) => ({ docId: "D1", nodeId: "N1", label }));
  assert.match(html, /^<span>见 <\/span><span class="node-mention" id="[\w-]{10}" spellcheck="false" contenteditable="false" data-doc="D1" data-node="N1" data-text="([^"]+)"><span>标题一<\/span><\/span>$/);
  const dataText = html.match(/data-text="([^"]+)"/)![1];
  assert.deepEqual(JSON.parse(decodeURIComponent(dataText)), [{ type: 1, text: "标题一", style: {} }]);
});

test("#标签按幕布网页的规则识别成 class=\"tag\"", () => {
  // 期望的 HTML 取自幕布网页里输入「#测试 #标签 」后保存的节点
  assert.equal(renderRichText("#测试 #标签 ", noMention),
    '<span class="tag">#测试</span><span> </span><span class="tag">#标签</span><span> </span>');
  assert.equal(renderRichText("C# 与 a#b", noMention), "<span>C# 与 a#b</span>"); // # 前是字母数字不算
  assert.equal(renderRichText("中文#标签。", noMention), '<span>中文</span><span class="tag">#标签</span><span>。</span>');
  assert.equal(renderRichText("#1", noMention), '<span class="tag">#1</span>');
  assert.equal(renderRichText("#a\\*b", noMention), '<span class="tag">#a</span><span>*b</span>'); // 字面 * 也是分隔符
  assert.equal(renderRichText("\\#测试 #a#b", noMention), "<span>#测试 #a#b</span>"); // \# 是字面 #
  assert.equal(renderRichText("**#粗** `#码` [#链](https://a.com)", noMention).replace(/data-id="[^"]+"/, ""),
    '<span class="bold tag">#粗</span><span> </span><span class="codespan">#码</span><span> </span>'
      + '<a class="content-link"  target="_blank" spellcheck="false" rel="noreferrer" href="https://a.com"><span class="content-link-text">#链</span></a>');
});

test("没有格式语法时与纯文本写法一致", () => {
  assert.equal(renderRichText("普通 * 星号", noMention), "<span>普通 * 星号</span>");
});

test("粗体和斜体在互相嵌套时保留两层格式", () => {
  assert.equal(renderRichText("*甲 **乙** 丙*", noMention),
    '<span class="italic">甲 </span><span class="italic bold">乙</span><span class="italic"> 丙</span>');
  assert.equal(renderRichText("**甲 *乙***", noMention),
    '<span class="bold">甲 </span><span class="bold italic">乙</span>');
  assert.equal(renderRichText("***甲**乙* *甲**乙***", noMention),
    '<span class="italic bold">甲</span><span class="italic">乙</span><span> </span>'
      + '<span class="italic">甲</span><span class="italic bold">乙</span>');
});

test("粗斜体内以空白包围的双星号保留为文字", () => {
  assert.equal(renderRichText("***x ** y***", noMention), '<span class="bold italic">x ** y</span>');
});

test("兼容相邻的斜体标记，也能识别斜体里的粗体", () => {
  assert.equal(renderRichText("*斜**斜*", noMention), '<span class="italic">斜</span><span class="italic">斜</span>');
  assert.equal(renderRichText("*甲**乙**丙*", noMention),
    '<span class="italic">甲</span><span class="italic bold">乙</span><span class="italic">丙</span>');
});

test("行内代码保留反斜杠和较短的反引号串", () => {
  assert.equal(renderRichText("**`` `a\\.**b` ``**", noMention), '<span class="bold codespan">`a\\.**b`</span>');
  assert.equal(renderRichText("`/\\./`", noMention), '<span class="codespan">/\\./</span>');
  assert.equal(renderRichText("\\`字面`", noMention), "<span>`字面`</span>");
});

test("感叹号后的零宽分隔符只在链接、关联和挖空的格式边界移除", () => {
  const literal = "!\u200b\u200b[";
  assert.equal(renderRichText("`" + literal + "`", noMention), '<span class="codespan">' + literal + '</span>');
  assert.equal(renderRichText(literal, noMention), "<span>" + literal + "</span>");
  assert.equal(renderRichText("#标签" + literal, noMention), '<span class="tag">#标签</span><span>' + literal + '</span>');
  const href = "https://example.com/" + literal;
  assert.ok(renderRichText("[链接](" + href + ")", noMention).includes('href="' + href + '"'));
  assert.ok(renderRichText("[链接" + literal + "](https://example.com/)", noMention).includes('>链接' + literal + '</span>'));
  const mention = (label: string) => ({ docId: "D", nodeId: "N", label });
  for (const [text, fragment] of [
    ["链接](https://example.com/)", '<a class="content-link"'],
    ["[节点]]", '<span class="node-mention"'],
    ["=文字=]", '<span class="mask">'],
  ]) {
    assert.ok(renderRichText(literal + text, mention).startsWith("<span>!</span>" + fragment), text);
  }
  assert.ok(renderRichText("[[说明" + literal + "]]", mention).includes("<span>说明" + literal + "</span>"));
});

test("网址里的反引号不能让后续代码示例变成图片附件", () => {
  const input = '<a href="https://example.com/`x">链接</a><span> </span><span class="codespan">![](/tmp/a.png)</span>';
  const markdown = htmlToRich(input);
  const { text, images } = splitImages(markdown);
  assert.deepEqual(images, []);
  assert.match(renderRichText(text, noMention), /href="https:\/\/example\.com\/`x"[\s\S]*<span class="codespan">!\[\]\(\/tmp\/a\.png\)<\/span>$/);
  const linkedExample = "`[链接](https://example.com/x) ![](/tmp/a.png)`";
  assert.deepEqual(splitImages(linkedExample), { text: linkedExample, images: [] });
});

test("收集合法链接、图片和关联的范围，跳过代码里的示例", () => {
  const links = ["[链](https://example.com/![图](/tmp/a.png))", "[[示例 ![图](/tmp/a.png)]]", "![](/tmp/b.png)", "\\![](/tmp/c.png)"];
  for (const source of [links.join(" "), "`[代码](https://example.com)` " + links.join(" ")]) {
    const ranges: { start: number; end: number }[] = [];
    inlineCodeSpans(source, ranges);
    assert.deepEqual(ranges.map(({ start, end }) => source.slice(start, end)), links);
  }
});

test("链接保留任意层配对的括号，转义图片仍是普通文字", () => {
  const html = renderRichText("**[条目](https://example.org/wiki/a_(b_(c)))**", noMention);
  assert.match(html, /^<a class="bold content-link"[^>]*href="https:\/\/example\.org\/wiki\/a_\(b_\(c\)\)"[^>]*><span class="content-link-text">条目<\/span><\/a>$/);
  assert.equal(renderRichText("\\![图](/tmp/a.png)", noMention), "<span>![图](/tmp/a.png)</span>");
});

test("开头的标记转成标题、图标、待办，顺序不限", () => {
  assert.deepEqual(parseRichPrefix("{h2} {emoji:💡} [x] 内容"), { text: "内容", heading: 2, emoji: "💡", taskStatus: 2 });
  assert.deepEqual(parseRichPrefix("[ ] 待办"), { text: "待办", taskStatus: 1 });
  assert.deepEqual(parseRichPrefix("普通 {h1}"), { text: "普通 {h1}" });
});

test("花括号标记可连写、后面可不加空格", () => {
  assert.deepEqual(parseRichPrefix("{h1}{emoji:💡}标题"), { text: "标题", heading: 1, emoji: "💡" });
  assert.deepEqual(parseRichPrefix("{h2}**加粗**"), { text: "**加粗**", heading: 2 });
  assert.deepEqual(parseRichPrefix("{h3}****粗"), { text: "****粗", heading: 3 });
  assert.deepEqual(parseRichPrefix("{emoji:💡}{red}红{/red}"), { text: "{red}红{/red}", emoji: "💡" });
  assert.deepEqual(parseRichPrefix("[ ] {due:2026-12-11 22:30}{remind:before_5_min}提醒"),
    { text: "提醒", taskStatus: 1, due: "2026-12-11 22:30", remind: "before_5_min" });
  assert.deepEqual(parseRichPrefix("{h1}[x] 完成"), { text: "完成", heading: 1, taskStatus: 2 });
});

test("待办标记后必须有空格，开头的 [x](链接) 仍是链接", () => {
  assert.deepEqual(parseRichPrefix("[x](https://a.com) 链接"), { text: "[x](https://a.com) 链接" });
  assert.deepEqual(parseRichPrefix("[ ](https://a.com)"), { text: "[ ](https://a.com)" });
  assert.deepEqual(parseRichPrefix("{h1}[x](https://a.com)"), { text: "[x](https://a.com)", heading: 1 });
  assert.deepEqual(parseRichPrefix("[x]**粗**"), { text: "[x]**粗**" });
  assert.deepEqual(parseRichPrefix("[x]"), { text: "", taskStatus: 2 });
});

test("转义的花括号不是标记", () => {
  assert.deepEqual(parseRichPrefix("\\{h1}标题"), { text: "\\{h1}标题" });
});

test("上万个未闭合的链接、关联、挖空标记解析不会平方级变慢", () => {
  for (const unit of ["![a](", "[[a ", "[=a ", "[a "]) {
    const begin = performance.now();
    const source = unit.repeat(20000) + "]";
    splitImages(source);
    renderRichText(source, () => assert.fail("没有关联"));
    assert.ok(performance.now() - begin < 2000, `${unit} 耗时 ${Math.round(performance.now() - begin)}ms`);
  }
});
