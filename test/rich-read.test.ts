import { test } from "node:test";
import assert from "node:assert/strict";
import { docToMarkdown, htmlToRich, htmlToText, IMAGE_HOST, markdownToOutline, richOutline, singleTable, splitImages } from "../src/markdown.ts";
import { imageSize } from "../src/images.ts";
import { renderTable } from "../src/table.ts";
import { renderRichText } from "../src/rich.ts";
import { findNode, mentionResolver, outlineNodes, type DocumentData } from "../src/mubu-client.ts";

// 节点 HTML 取自幕布网页编辑器实际保存的数据
const MENTION = '<span>建立关联 </span><span class="node-mention" id="DnUy2XWhjR" spellcheck="false" contenteditable="false" '
  + 'data-doc="43hPdWl_GC7" data-node="8AdJG1VGVR" data-text="%5B%5D"><span>标题一</span></span><span></span>';

test("图片套在链接里时挂到节点，链接文字换成图片说明", () => {
  assert.deepEqual(splitImages("[![图](/p.png)](https://site.com)"), { text: "[图](https://site.com)", images: ["/p.png"] });
  assert.deepEqual(splitImages("前 [![](~/a.png)](https://e.org) 后 ![二](/b.png)"),
    { text: "前 [图片](https://e.org) 后", images: ["~/a.png", "/b.png"] });
  assert.deepEqual(splitImages("[见 ![图](/p.png) 说明](https://site.com)"), { text: "[见 图 说明](https://site.com)", images: ["/p.png"] });
  // 描述里的本地图片不上传，说明和路径留在链接后面
  assert.deepEqual(splitImages("[![图](/p.png)](https://site.com)", false), { text: "[图](https://site.com) 图（/p.png）", images: [] });
  const code = "`[![图](/p.png)](https://site.com)`";
  assert.deepEqual(splitImages(code), { text: code, images: [] });
});

test("图片外层的链接无法识别时报错，不能只上传图片而丢掉链接", () => {
  // 渲染器不支持链接标题，悄悄降级会留下 [](https://… "标题") 这样的字面文字
  for (const attach of [true, false]) {
    assert.throws(() => splitImages('[![图](/p.png)](https://site.com "标题")', attach), /无法识别图片外层的链接/);
  }
  // 链接文字里成对的方括号是普通文字，链接和附件都要保留
  const nested = splitImages("[![图](/p.png) [注] 说明](https://site.com)");
  assert.deepEqual(nested.images, ["/p.png"]);
  const html = renderRichText(nested.text, () => assert.fail("没有关联"));
  assert.match(html, /^<a .+href="https:\/\/site\.com"/);
  assert.equal(htmlToText(html), "图 [注] 说明");
  // 外层方括号没有接链接时，里面的链接照常识别
  assert.deepEqual(splitImages("[前 [![图](/p.png)](https://site.com)"), { text: "[前 [图](https://site.com)", images: ["/p.png"] });
  // 不接链接的方括号只是文字，图片照常挂到节点
  assert.deepEqual(splitImages("[![图](/p.png)]"), { text: "[]", images: ["/p.png"] });
});

test("链接网址和关联文字内的图片示例不能触发附件读取", () => {
  for (const text of [
    "[文档](https://example.org/![图](/tmp/a.png))", "[[说明 ![图](/tmp/a.png)]]",
    "[文档](https://example.org/[![图](/tmp/a.png)](https://x.org))", "[[说明 [![图](/tmp/a.png)](https://x.org)]]",
  ]) {
    assert.deepEqual(splitImages(text), { text, images: [] });
    assert.deepEqual(splitImages(text + " ![真图](/tmp/b.png)"), { text, images: ["/tmp/b.png"] });
  }
});

test("链接文字中的代码方括号不会把网址里的示例变成附件", () => {
  for (const code of ["`[`", "`]`", "`[样例]`", "``a`[b]``", "`[链接](https://a.org)`", "`[![样例](/example.png)](https://a.org)`"]) {
    for (const url of ["https://x.org/![图](/tmp/a.png)", "https://x.org/[![图](/tmp/a.png)](https://nested.org)"]) {
      const text = `[说明 ${code}](${url})`;
      assert.deepEqual(splitImages(text + " ![真图](/b.png)"), { text, images: ["/b.png"] });
      const html = renderRichText(text, () => assert.fail("没有关联"));
      assert.ok(html.includes(`href="${url}"`), html);
      assert.equal(htmlToText(html), "说明 " + code);
    }
  }
});

test("同一链接含多张图片时按原顺序挂载，并保留链接和各图说明", () => {
  assert.deepEqual(splitImages("[![甲](/a.png) 与 ![乙](~/b.png)](https://x.com)"), {
    text: "[甲 与 乙](https://x.com)", images: ["/a.png", "~/b.png"],
  });
});

test("链接内围栏首个反引号被转义时，剩余围栏仍保护方括号与网址里的示例", () => {
  for (const width of [1, 2, 3]) {
    const fence = "`".repeat(width);
    const label = "说明 \\`" + fence + "a[" + fence;
    const url = "https://x.org/![图](/example.png)";
    const link = `[${label}](${url})`;
    assert.deepEqual(splitImages(link + " ![真图](/real.png)"), { text: link, images: ["/real.png"] });
    const html = renderRichText(link, () => assert.fail("没有关联"));
    assert.ok(html.includes(`href="${url}"`), html);
    assert.equal(htmlToText(html), label.replace("\\", ""));
  }
});

test("链接文字中的代码方括号与真实图片能同时写入", () => {
  for (const code of [
    "`[`", "`]`", "`[代码]`", "``a`[b]``", "`[示例](https://code.org)`", "`![示例](/example.png)`",
    "`](https://code.org)`", "`](/example.png) 尾部`",
  ]) {
    const url = "https://x.org/![网址示例](/url.png)";
    for (const label of [`${code} ![真图](/a.png)`, `![真图](/a.png) ${code}`]) {
      const { text, images } = splitImages(`[${label}](${url})`);
      assert.deepEqual(images, ["/a.png"], label);
      const html = renderRichText(text, () => assert.fail("没有关联"));
      assert.match(html, /^<a /);
      assert.ok(html.includes(`href="${url}"`), html);
      assert.equal(htmlToText(html), label.replace("![真图](/a.png)", "真图"));
    }
  }
});

test("链接内图片说明中的方括号和反引号不截断链接或吞掉附件", () => {
  for (const alt of ["甲[乙", "甲\\[乙", "甲\\]乙", "甲\\\\[乙", "甲`乙", "甲``乙", "甲`x`乙"]) {
    const { text, images } = splitImages(`[![${alt}](/a.png)](https://x.org)`);
    assert.deepEqual(images, ["/a.png"]);
    const html = renderRichText(text, () => assert.fail("没有关联"));
    assert.match(html, /^<a .+ href="https:\/\/x\.org">/);
    assert.equal(htmlToText(html), alt.replace(/\\([\\[\]])/g, "$1"));
  }
});

test("外部图片说明中的方括号不截断转换后的链接文字", () => {
  const { text, images } = splitImages("![甲[乙](https://x.org/a.png)");
  assert.deepEqual(images, []);
  const html = renderRichText(text, () => assert.fail("没有关联"));
  assert.match(html, /^<a .+ href="https:\/\/x\.org\/a\.png">/);
  assert.equal(htmlToText(html), "甲[乙");
});

test("链接文字末尾的反引号不能和附件说明重新配对", () => {
  const split = splitImages("[![a`b](/a.png) `](https://x.org)");
  assert.deepEqual(split.images, ["/a.png"]);
  const html = renderRichText(split.text, () => assert.fail("没有关联"));
  assert.ok(html.startsWith("<a ") && html.includes('href="https://x.org"'));
  assert.equal(htmlToText(html), "a`b `");
});

function imageScanCpuTime(input: string, expectedImages: number, expectedText?: string): number {
  const samples = Array.from({ length: 5 }, () => {
    const start = process.cpuUsage();
    const result = splitImages(input);
    const elapsed = process.cpuUsage(start);
    assert.equal(result.images.length, expectedImages);
    if (expectedText !== undefined) assert.equal(result.text, expectedText);
    return elapsed.user + elapsed.system;
  });
  // 用预热后的 CPU 时间低值减少调度或垃圾回收造成的波动。
  return Math.min(...samples);
}

function checkImageScanGrowth(measure: (scale: number) => number) {
  const small = measure(1);
  const large = measure(4);
  assert.ok(large < small * 10, `输入扩大 4 倍，CPU 时间扩大 ${(large / small).toFixed(1)} 倍`);
}

test("大量独立图片链接中的代码示例不上传，解析耗时不随链接数平方增长", () => {
  const item = "[![甲](/a.png) 与 `![示例](/b.png)`](https://x.org) ";
  const begin = performance.now();
  const { images } = splitImages(item.repeat(2000));
  assert.deepEqual(images, Array(2000).fill("/a.png"));
  assert.ok(performance.now() - begin < 2000, "不应为每个图片链接重新扫描全文");
  checkImageScanGrowth(scale => imageScanCpuTime(item.repeat(1200 * scale), 1200 * scale));
});

test("未闭合的图片标记保留为文字，解析耗时不随标记数平方增长", () => {
  checkImageScanGrowth(scale => {
    const text = "![未闭合".repeat(1500 * scale);
    return imageScanCpuTime(text, 0, text);
  });
});

test("图片前的空白只移除紧邻的部分，较长空白串也只扫一次", () => {
  checkImageScanGrowth(scale => {
    const title = " ".repeat(3000 * scale) + "标题";
    return imageScanCpuTime(title + " \t ![图](/a.png)", 1, title);
  });
});

test("链接文字内的行内代码不会成为本地附件", () => {
  const source = "[示例 `![图](/tmp/a.png)`](https://x.com)";
  const split = splitImages(source);
  assert.deepEqual(split.images, []);
  const html = renderRichText(split.text, () => assert.fail("没有关联"));
  assert.match(html, /href="https:\/\/x\.com"/);
  assert.equal(htmlToText(html), "示例 `![图](/tmp/a.png)`");
  assert.deepEqual(splitImages("[![真图](/b.png) 与 `![示例](/a.png)`](https://x.com)"), {
    text: "[真图 与 `![示例\\](/a.png)`](https://x.com)", images: ["/b.png"],
  });
  const nested = "[示例 `[![图](/tmp/a.png)](https://x.com)`]";
  assert.deepEqual(splitImages(nested), { text: nested, images: [] });
});

test("普通左方括号和挖空标记不影响图片链接", () => {
  const link = "[![图](/tmp/a.png)](https://x.org)";
  assert.deepEqual(splitImages("[=" + link + "=]"), { text: "[=[图](https://x.org)=]", images: ["/tmp/a.png"] });
  assert.deepEqual(splitImages("[说明 " + link), { text: "[说明 [图](https://x.org)", images: ["/tmp/a.png"] });
  const render = (source: string) => renderRichText(splitImages(source).text, () => assert.fail("没有关联"));
  assert.equal(htmlToRich(render("[=前 " + link + " 后=]")), "[=前 [图](https://x.org) 后=]");
  assert.equal(htmlToText(render("[说明 " + link)), "[说明 图");
  assert.equal(htmlToText(render("[文\\[字](https://x.org)")), "文[字");
});

test("不支持的表格明确提示，其他节点仍能读取和按正文定位", () => {
  const nodes = [{ id: "A", text: "目标" }, { id: "B", text: '<div class="table-container"></div>' }];
  const md = docToMarkdown("T", nodes, { includeIds: true });
  assert.match(md, /目标 <!-- id:A -->/);
  assert.match(md, /表格.*无法.*id:B/);
  assert.equal(findNode(nodes, "目标").node.id, "A");
  assert.equal(mentionResolver("D", nodes, [])("目标").nodeId, "A");
  assert.equal(mentionResolver("D", [], [], new Map([["R", nodes]]))("R#目标").nodeId, "A");
  assert.equal(findNode(nodes, "## 目标 <!-- id:A -->").node.id, "A");
  assert.throws(() => findNode(nodes, "## 过期 <!-- id:A -->"), /不一致/);
});

test("无法转换的表格前后仍保留所有顶层节点", () => {
  const nodes = [{ text: "前文" }, { text: '<div class="table-container"></div>' }, { text: renderTable([["末表"]]) }];
  const top = markdownToOutline(docToMarkdown("T", nodes))[0].children;
  assert.deepEqual(top.map(node => node.table?.[0][0] ?? node.text.slice(0, 1)), ["前", "⚠", "末表"]);
});

test("附件网址中的单侧括号可从普通节点和表格原样写回", () => {
  const images = ["a(b.png", "c).png"].map(uri => ({ id: uri, uri, ow: 1, oh: 1 }));
  for (const text of ["正文", renderTable([["表头"], ["正文"]])]) {
    const md = docToMarkdown("T", [{ text, images }]);
    assert.deepEqual(richOutline(markdownToOutline(md))[0].children?.[0].images, images.map(image => IMAGE_HOST + image.uri));
  }
});

test("表格附件网址的竖线和实体原文可直接写回", () => {
  const images = ["a|b.png", "c.png?text=&amp;&lt;&#32;", "d\\e().png"].map(uri => ({ id: uri, uri, ow: 1, oh: 1 }));
  const sources = images.map(image => IMAGE_HOST + image.uri);
  for (const rows of [[["表头"]], [["表头"], ["正文"]]]) {
    for (const includeIds of [false, true]) {
      const node = { id: "T", text: renderTable(rows), images };
      const md = docToMarkdown("T", [node], { includeIds });
      const [item] = richOutline(markdownToOutline(md))[0].children!;
      assert.deepEqual(item?.table, rows);
      assert.deepEqual(item?.images, sources);
      const table = md.slice(md.indexOf("|")).trim();
      assert.deepEqual(singleTable(table)?.images, sources);
    }
  }
});

test("表格读入兼容附件后的结束竖线", () => {
  const url = IMAGE_HOST + "a.png";
  assert.deepEqual(singleTable("| 表头 |\n| --- |\n| 正文 | ![图](" + url + ") | <!-- id:T -->")?.images, [url]);
});

test("表格中分属两列的反引号不能吞掉列分隔符", () => {
  const rows = [["`x", "y`"], ["\\`", "``"]];
  assert.deepEqual(markdownToOutline(htmlToRich(renderTable(rows)))[0].table, rows);
});

test("表格导出后保留节点标记与附件，单元格中的图片仍是文字", () => {
  for (const rows of [[["标题"]], [["标题"], ["![图](/tmp/a.png)"]]]) {
    const node = { id: "A", text: renderTable(rows), images: [{ id: "I", uri: "a.png", ow: 1, oh: 1 }] };
    for (const flags of [{}, { heading: 2, emoji: "🌱", taskStatus: 1 }]) {
      const md = docToMarkdown("标题", [{ text: "前文" }, { ...node, ...flags }], { includeIds: true });
      const item = richOutline(markdownToOutline(md))[0].children?.[1];
      assert.deepEqual(item?.table, rows);
      assert.deepEqual(item?.images, [IMAGE_HOST + "a.png"]);
    }
  }
});

test("网页表格导出后仍能定位并写回，保留空白、换行、实体和转义", () => {
  const rows = [["名称", "说明"], ["&lt;", "  1  "], ["茶 & 水", "早\n晚"], ["\\|", "<br>"]];
  const nodes = [{ text: "路线", children: [{ id: "T", text: renderTable(rows) }] }];
  for (const includeIds of [false, true]) {
    const md = docToMarkdown("T", nodes, { includeIds });
    const table = md.slice(md.indexOf("|")).trim();
    assert.equal(findNode(nodes, table).node.id, "T");
    assert.deepEqual(markdownToOutline(md)[0].children[0].children[0].table, rows);
  }
});
const LINK = '<span>链接 </span><a class="content-link" data-id="XrOPNx25eT" target="_blank" spellcheck="false" '
  + 'rel="noreferrer" href="https://shopify.dev/?a=1&amp;b=2"><span class="content-link-text">Shopify</span></a>';

test("htmlToRich 把幕布格式还原成写入语法", () => {
  assert.equal(
    htmlToRich('<span>a </span><span class="bold">粗</span><span class="mask">空</span><span class="codespan">&lt;b&gt;</span>'),
    "a **粗**[=空=]`<b>`",
  );
  assert.equal(htmlToRich('<span class="highlight-yellow">黄</span><span class="highlight-red">红底</span><span class="text-color-blue">蓝</span>'),
    "==黄=={bg-red}红底{/bg-red}{blue}蓝{/blue}");
  assert.equal(htmlToRich(MENTION), "建立关联 [[标题一]]");
  assert.equal(htmlToRich(LINK), "链接 [Shopify](https://shopify.dev/?a=1&b=2)");
  assert.equal(htmlToRich("<span>第一行<br>第二行</span>"), "第一行\n第二行");
});

test("链接经过 Markdown 往返后仍打开同一个地址", () => {
  for (const href of [" https://example.org/a ", "https://example.org/a\tb\rc\nd", "https://example.org/a b"]) {
    const md = htmlToRich('<a href="' + href + '">链接</a>');
    const saved = renderRichText(md, () => assert.fail("没有关联"));
    const address = saved.match(/\bhref="([^"]*)"/)?.[1];
    assert.ok(address, saved);
    assert.equal(new URL(address).href, new URL(href).href);
  }
});

test("写入语法经 renderRichText 再 htmlToRich 能原样读回", () => {
  const source = "a **粗** *斜* ~~删~~ `码` [=空=] <u>下</u> ==亮== {bg-cyan}青底{/bg-cyan} {red}红{/red} [链](https://x.com) [[目标]]";
  const html = renderRichText(source, (label) => ({ docId: "D", nodeId: "N", label }));
  assert.equal(htmlToRich(html), source);
});

test("富文本读取保留段落间换行与行内代码中的字面文本", () => {
  const html = '<p><span class="bold">第一段</span></p> <p>第二段</p>';
  assert.equal(htmlToRich(html), "**第一段**\n第二段");
  const code = '<span class="bold codespan">`/\\./`</span>';
  assert.equal(renderRichText(htmlToRich(code), () => assert.fail("没有关联")), code);
  const adjacent = '<span class="codespan">甲</span><span class="codespan">`乙`</span>';
  assert.equal(renderRichText(htmlToRich(adjacent), () => assert.fail("没有关联")),
    '<span class="codespan">甲`乙`</span>');
  const solo = '<span class="codespan">甲 `` 乙</span>';
  const [item] = richOutline(markdownToOutline("## " + htmlToRich(solo)));
  assert.equal(item.rich, true);
  assert.equal(renderRichText(item.text, () => assert.fail("没有关联")), solo);
});

test("链接读出再写回保留配对和转义括号", () => {
  const noMention = () => assert.fail("没有关联");
  for (const path of ["Function_(math)", "single)"]) {
    const href = "https://example.org/" + path;
    const html = '<a class="content-link" href="' + href + '">项目[2]</a>';
    const rewritten = renderRichText(htmlToRich(html), noMention);
    assert.match(rewritten, /class="content-link"/);
    assert.equal(rewritten.match(/\bhref="([^"]*)"/)?.[1], href);
    assert.equal(htmlToText(rewritten), "项目[2]");
  }
});

test("字面图片示例保持原文，描述里的本地图片显示路径", () => {
  const literal = '`![示例](/tmp/x.png)` 或 \\![截图](/tmp/y.png)';
  const [item] = richOutline(markdownToOutline("- " + literal + "\n  > ![**说明**](/tmp/#x*\\).png) ![网页](https://example.com/x.png)"));
  assert.equal(item.images, undefined);
  assert.equal(item.text, literal);
  const noMention = () => assert.fail("没有关联");
  assert.equal(htmlToText(renderRichText(item.text, noMention)), "![示例](/tmp/x.png) 或 ![截图](/tmp/y.png)");
  const note = renderRichText(item.note!, noMention);
  assert.equal(htmlToText(note), "**说明**（/tmp/#x*).png） 网页");
  assert.match(note, /href="https:\/\/example\.com\/x\.png"/);
  assert.doesNotMatch(note, /class="tag"/);
  const [invalid] = richOutline(markdownToOutline("![外部](ftp://example.com/x.png)"));
  assert.throws(() => renderRichText(invalid.text, noMention), /链接只支持 http\(s\)/);
});

test("字面格式符号用反斜杠转义，写入后显示原字符，读回带转义", () => {
  const mention = (label: string) => ({ docId: "D", nodeId: "N", label });
  const source = "a \\*\\* b \\[[x]] c \\=\\= d \\`e\\` \\{red}f \\<u>g C:\\\\dir **粗\\*体**";
  const html = renderRichText(source, mention);
  assert.equal(htmlToText(html), "a ** b [[x]] c == d `e` {red}f <u>g C:\\dir 粗*体");
  assert.match(html, /<span class="bold">粗\*体<\/span>/);
  assert.equal(htmlToRich(html), "a \\*\\* b \\[\\[x]] c \\=\\= d \\`e\\` \\{red}f \\<u>g C:\\\\dir **粗\\*体**");
  // 不是格式符号前的反斜杠保持原样
  assert.equal(htmlToText(renderRichText("C:\\dir", mention)), "C:\\dir");
  // 字面的待办标记不会被当成待办
  assert.equal(docToMarkdown("T", [{ text: "<span>[ ] 不是待办</span>" }]), "# T\n\n## \\[ ] 不是待办\n");
});

test("嵌套格式写入为幕布的多 class span，读回保持原写法", () => {
  const mention = (label: string) => ({ docId: "D", nodeId: "N", label });
  const html = renderRichText("a **粗{red}红{/red}** [=**挖空粗**=]", mention);
  assert.equal(html, '<span>a </span><span class="bold">粗</span><span class="bold text-color-red">红</span>'
    + '<span> </span><span class="mask bold">挖空粗</span>');
  // 相邻片段共有的外层格式合并成一对标记，读出与写入时的写法相同
  assert.equal(htmlToRich(html), "a **粗{red}红{/red}** [=**挖空粗**=]");
  // 读回的写法再写一次，结果不变
  assert.equal(renderRichText(htmlToRich(html), mention), html);
  // 代码内部不解析格式；代码叠加其他格式时读成代码在最内层
  assert.equal(renderRichText("**`a*b*`**", mention), '<span class="bold codespan">a*b*</span>');
  assert.equal(htmlToRich('<span class="codespan bold">x</span>'), "**`x`**");
});

test("斜体两侧带空白、粗斜体、相邻的粗体和斜体都能读出再写回", () => {
  const mention = (label: string) => ({ docId: "D", nodeId: "N", label });
  const cases = [
    ['<span>a</span><span class="italic"> 重点 </span><span>b</span>', "a *重点* b", '<span>a </span><span class="italic">重点</span><span> b</span>'],
    ['<span class="bold italic"> 粗斜 </span>', " ***粗斜*** ", '<span> </span><span class="bold italic">粗斜</span><span> </span>'],
    ['<span class="italic bold">斜粗</span>', "***斜粗***", '<span class="bold italic">斜粗</span>'],
    ['<span class="bold">粗</span><span class="italic">斜</span>', "**粗***斜*", '<span class="bold">粗</span><span class="italic">斜</span>'],
    ['<span class="italic">斜</span><span class="bold">粗</span>', "*斜***粗**", '<span class="italic">斜</span><span class="bold">粗</span>'],
    ['<span class="italic">   </span>', "   ", "<span>   </span>"],
    // 格式跨换行（网页里给多行描述加粗后就是这样存的）
    ['<span>a</span><span class="bold">甲\n乙</span>', "a**甲\n乙**", '<span>a</span><span class="bold">甲\n乙</span>'],
    ['<span>a</span><span class="text-color-red strikethrough">甲\n乙</span>', "a{red}~~甲\n乙~~{/red}", '<span>a</span><span class="text-color-red strikethrough">甲\n乙</span>'],
    // 两段粗斜体之间隔着文字，不能连成一段
    ['<span class="bold italic">甲</span><span>乙</span><span class="bold italic">x</span>', "***甲***乙***x***", '<span class="bold italic">甲</span><span>乙</span><span class="bold italic">x</span>'],
  ];
  for (const [html, rich, rewritten] of cases) {
    assert.equal(htmlToRich(html), rich);
    assert.equal(renderRichText(rich, mention), rewritten);
  }
});

test("链接和关联带外层格式：读出带标记，写回存成幕布的多 class", () => {
  const mention = (label: string) => ({ docId: "D", nodeId: "N", label });
  // HTML 取自幕布网页里选中链接、关联后按 Cmd+B 实际保存的数据（去掉了无关属性）
  const link = '<span class="bold">前 </span><a class="bold content-link" href="https://mubu.com/"><span class="content-link-text">幕布</span></a>';
  const ref = '<span class="bold text-color-red node-mention" data-doc="D" data-node="N"><span>标题一</span></span>';
  assert.equal(htmlToRich(link), "**前 [幕布](https://mubu.com/)**");
  assert.equal(htmlToRich(ref, "D"), "**{red}[[标题一]]{/red}**");
  const ids = (html: string) => html.replace(/ (?:data-)?id="[^"]*"/g, "");
  const written = ids(renderRichText("**前 [幕布](https://mubu.com/)**", mention));
  assert.match(written, /^<span class="bold">前 <\/span><a class="bold content-link" [^>]*href="https:\/\/mubu.com\/">/);
  assert.match(ids(renderRichText("**{red}[[标题一]]{/red}**", mention)), /^<span class="bold text-color-red node-mention" /);
  assert.equal(htmlToRich(written), "**前 [幕布](https://mubu.com/)**");
  // 旧版读出的 **** 写法仍能写回成同样的结果
  assert.equal(ids(renderRichText("**前 ****[幕布](https://mubu.com/)**", mention)), written);
});

test("接口返回的文档没有大纲时明确报错，不当成空文档", () => {
  const node = { id: "a", text: "<span>x</span>" };
  assert.deepEqual(outlineNodes({ baseVersion: 3, definition: JSON.stringify({ nodes: [node] }) }), [node]);
  assert.deepEqual(outlineNodes({ baseVersion: 3, definition: { nodes: [node] } }), [node]);
  // 新建还没写过的文档（版本 0）没有大纲是正常的
  assert.deepEqual(outlineNodes({ baseVersion: 0 }), []);
  // 实测：删光所有节点后幕布返回 definition "{}"（版本不为 0），是空文档
  assert.deepEqual(outlineNodes({ baseVersion: 2, definition: "{}" }), []);
  // 实测：网页里新建、还没输入内容的文档只有样式字段
  assert.deepEqual(outlineNodes({ baseVersion: 1, definition: '{"customStyle":"{}"}' }), []);
  assert.deepEqual(outlineNodes({ baseVersion: 1, definition: '{"colorScheme":"color_white_1","customStyle":"{}"}' }), []);
  for (const document of [{ baseVersion: 3 }, { baseVersion: 3, definition: '{"other":1}' }, { baseVersion: 3, definition: { nodes: {} } }]) {
    assert.throws(() => outlineNodes(document as DocumentData), /幕布返回的文档格式不认识/);
  }
});

test("节点图片附件可读写，外部图片转链接，描述保留本地路径", () => {
  const cdn = `${IMAGE_HOST}document_image/a.png`;
  const [item] = richOutline(markdownToOutline(`- 看图 ![图](/tmp/x.png) ![](${cdn}) ![外](https://e.com/b.png)\n  > 描述 ![d](/tmp/y.png)`));
  assert.equal(item.text, "看图 [外](https://e.com/b.png)");
  assert.deepEqual(item.images, ["/tmp/x.png", cdn]);
  assert.equal(item.note, "描述 d（/tmp/y.png）");
  // 读：图片接在文字后面；只有图片的节点也要输出
  const nodes = [
    { id: "a", text: "<span>有图</span>", images: [{ id: "i", uri: "document_image/a.png", ow: 1, oh: 1 }] },
    { id: "b", text: "", images: [{ id: "j", uri: "document_image/b.png", ow: 1, oh: 1 }] },
  ];
  const md = docToMarkdown("T", nodes);
  assert.equal(md, `# T\n\n## 有图 ![image](${cdn})\n## ![image](${IMAGE_HOST}document_image/b.png)\n`);
  // 写回：幕布图片网址重新挂到对应节点上
  const [root] = richOutline(markdownToOutline(md));
  assert.deepEqual(root.children!.map(({ text, images }) => [text, images]),
    [["有图", [cdn]], ["", [`${IMAGE_HOST}document_image/b.png`]]]);
  // 照抄带图片的整行作为 target 也能定位
  assert.equal(findNode(nodes, `有图 ![image](${cdn})`).node.id, "a");
});

test("imageSize 拒绝截断的 PNG、GIF、JPEG 和不支持的 WebP", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47]);
  new DataView(png.buffer).setUint32(16, 40);
  new DataView(png.buffer).setUint32(20, 24);
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 30, 0, 20, 0]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 16, 0, 32, 3]);
  const webp = new TextEncoder().encode("RIFF0000WEBPVP8 ");
  for (const bytes of [png, gif, jpeg, webp]) {
    assert.throws(() => imageSize(bytes), /只支持 PNG、JPEG、GIF/);
  }
});

test("描述按正文同样的格式语法读出", () => {
  // note HTML 取自幕布网页里给描述部分加粗后实际保存的数据
  const nodes = [{ text: "<span>带描述的节点</span>", note: '<span>这是</span><span class="bold">描述</span><br><span>a*b</span>' }];
  assert.equal(docToMarkdown("T", nodes), "# T\n\n## 带描述的节点\n  > 这是**描述**\n  > a\\*b\n");
});

test("跨文档关联：读出带文档 ID，写入到指定文档里找唯一同名节点", () => {
  // 结构取自幕布网页里 @ 选择术语表节点后实际保存的数据
  const html = '<span>参考</span><span class="node-mention" id="57nMp1UtVP" spellcheck="false" contenteditable="false" '
    + 'data-doc="7FuxitPPW67" data-node="r74puz82gv" data-text="%5B%5D"><span>Snippet：片段</span></span><span></span>';
  assert.equal(htmlToRich(html, "7FuxitPPW67"), "参考[[Snippet：片段]]");
  assert.equal(htmlToRich(html, "43hPdWl_GC7"), "参考[[7FuxitPPW67#Snippet：片段]]");

  const local = [{ id: "L1", text: "<span>标题一</span>" }, { id: "L2", text: "<span>C#基础</span>" }];
  const external = new Map<string, any>([
    ["7FuxitPPW67", [{ id: "r74puz82gv", text: "<span>Snippet：片段</span>", children: [{ id: "x", text: "<span>重名</span>" }, { id: "y", text: "<span>重名</span>" }] }]],
    ["broken", new Error("无权限")],
  ]);
  const resolve = mentionResolver("43hPdWl_GC7", local, [], external);
  assert.deepEqual(resolve("7FuxitPPW67#Snippet：片段"), { docId: "7FuxitPPW67", nodeId: "r74puz82gv", label: "Snippet：片段" });
  assert.deepEqual(resolve("标题一"), { docId: "43hPdWl_GC7", nodeId: "L1", label: "标题一" });
  assert.deepEqual(resolve("C#基础"), { docId: "43hPdWl_GC7", nodeId: "L2", label: "C#基础" }); // 本文档整段同名优先
  assert.deepEqual(resolve("43hPdWl_GC7#标题一"), { docId: "43hPdWl_GC7", nodeId: "L1", label: "标题一" });
  assert.throws(() => resolve("7FuxitPPW67#重名"), /2 个同名节点/);
  assert.throws(() => resolve("7FuxitPPW67#没有"), /找不到关联目标/);
  assert.throws(() => resolve("broken#x"), /读取失败：无权限/);
});

test("重名节点可以用 id:XXXX 或附有末尾 ID 注释的完整节点正文定位", () => {
  const nodes = [
    { id: "W1", text: "<span>第 1 周</span>", children: [{ id: "R1", text: "<span>复习</span>", note: "<span>周末</span>" }] },
    { id: "W2", text: "<span>第 2 周</span>", children: [{ id: "R2", text: "<span>复习</span>", taskStatus: 1 }] },
    { id: "E1", text: "" },
  ];
  assert.equal(docToMarkdown("T", nodes, { includeIds: true }),
    "# T\n\n## 第 1 周 <!-- id:W1 -->\n  - 复习 <!-- id:R1 -->\n    > 周末\n## 第 2 周 <!-- id:W2 -->\n  - [ ] 复习 <!-- id:R2 -->\n## <!-- id:E1 -->\n");
  // 默认输出不变
  assert.equal(docToMarkdown("T", nodes), "# T\n\n## 第 1 周\n  - 复习\n    > 周末\n## 第 2 周\n  - [ ] 复习\n");

  assert.throws(() => findNode(nodes, "复习"), /2 个同名节点.*include_ids/);
  assert.deepEqual(findNode(nodes, "id:R2").path, ["nodes", 1, "children", 0]);
  assert.equal(findNode(nodes, "  - [ ] 复习 <!-- id:R2 -->").node.id, "R2");
  assert.equal(findNode(nodes, "## <!-- id:E1 -->").node.id, "E1");
  assert.throws(() => findNode(nodes, "id:NOPE"), /找不到 ID 为 NOPE 的节点/);
});

test("Markdown 引用转描述、表格整体为一个节点、图片转链接，get_doc 输出能原样写回", () => {
  const md = [
    "> 独立引用",
    "",
    "| 术语 | Vue |", "| --- | :-: |", "| Section | 页面组件 |", "| Block | 子组件 |",
    "![架构图](https://x.com/a.png) 和 ![](https://x.com/b.png)",
    "## 周计划", "  > 每周日复盘", "  > 第二行", "  - [ ] 学 Liquid", "    > **重点**：过滤器",
  ].join("\n");
  assert.deepEqual(richOutline(markdownToOutline(md)).map(({ text, note, children }) => ({ text, note, kids: children?.map((c) => [c.text, c.note]) })), [
    { text: "独立引用", note: undefined, kids: [] },
    { text: "| 术语 | Vue |\n| --- | --- |\n| Section | 页面组件 |\n| Block | 子组件 |", note: undefined, kids: [] },
    { text: "[架构图](https://x.com/a.png) 和 [图片](https://x.com/b.png)", note: undefined, kids: [] },
    { text: "周计划", note: "每周日复盘\n第二行", kids: [["[ ] 学 Liquid", "**重点**：过滤器"]] },
  ]);
  // get_doc 的输出（带描述）写回后结构一致
  const nodes = [{ text: "<span>周计划</span>", note: "<span>每周日复盘</span>", children: [{ text: "<span>学</span>", note: '<span class="bold">重点</span>' }] }];
  const back = markdownToOutline(docToMarkdown("T", nodes).replace(/^# T\n\n/, ""));
  assert.deepEqual(back, [{ text: "周计划", note: "每周日复盘", children: [{ text: "学", note: "**重点**", children: [] }] }]);
});

test("docToMarkdown 输出标题、图标、待办标记和行内格式", () => {
  const nodes = [{ text: "<span>周计划</span>", heading: 2, emoji: "📅", children: [
    { text: '<span class="bold">学 Liquid</span>', taskStatus: 2 },
  ] }];
  assert.equal(docToMarkdown("T", nodes), "# T\n\n## {h2} {emoji:📅} 周计划\n  - [x] **学 Liquid**\n");
});

test("标签读出为 #文字，普通 # 带反斜杠，读出后原样写回", () => {
  const noMention = () => { throw new Error("不应解析关联"); };
  const tags = '<span class="tag">#测试</span><span> </span><span class="tag">#标签</span><span> </span>'; // 幕布网页实际保存的数据
  assert.equal(htmlToRich(tags), "#测试 #标签 ");
  assert.equal(renderRichText(htmlToRich(tags), noMention), tags);
  assert.equal(htmlToRich('<span class="bold tag">#粗</span>'), "**#粗**");
  const plain = "<span>C# 与 #不是标签</span>";
  assert.equal(htmlToRich(plain), "C\\# 与 \\#不是标签");
  assert.equal(renderRichText(htmlToRich(plain), noMention), plain);
  assert.equal(findNode([{ id: "T", text: tags }], "#测试 #标签").node.id, "T");
});

test("写回相邻标签和正文时保留各自范围", () => {
  const noMention = () => assert.fail("没有关联");
  for (const html of [
    '<span class="tag">#foo</span><span>tail</span>',
    '<span>pre</span><span class="tag">#foo</span>',
    '<span class="tag">#甲</span><span class="tag">#乙</span>',
    '<span class="bold tag">#foo</span><span class="bold">tail</span>',
  ]) {
    assert.equal(renderRichText(htmlToRich(html), noMention), html);
  }
});

test("含右方括号的关联目标读出后仍能写回", () => {
  for (const docId of ["D", "another"]) {
    for (const label of ["foo]]bar", "foo]", "foo\\]]"]) {
      const html = '<span class="node-mention" data-doc="D"><span>' + label + '</span></span>';
      const source = htmlToRich(html, docId);
      const saved = renderRichText(source, (wanted) => {
        assert.equal(wanted, (docId === "D" ? "" : "D#") + label);
        return { docId: "D", nodeId: "N", label };
      });
      assert.match(saved, /data-node="N"/);
      assert.equal(htmlToText(saved), label);
    }
  }
});

test("findNode 按纯文字或带格式的写法定位唯一节点，并给出路径", () => {
  const nodes = [
    { id: "A", text: "<span>顶层</span>", children: [{ id: "B", text: '<span class="bold">粗体</span>', taskStatus: 1 }] },
    { id: "C", text: "<span>重名</span>" },
    { id: "D", text: "<span>重名</span>" },
  ];
  assert.deepEqual(findNode(nodes, "粗体"), { node: nodes[0].children![0], path: ["nodes", 0, "children", 0], parentId: "A", index: 0 });
  assert.equal(findNode(nodes, "[ ] **粗体**").node.id, "B");
  assert.throws(() => findNode(nodes, "重名"), /2 个/);
  assert.throws(() => findNode(nodes, "不存在"), /找不到/);
});


test("幕布公式读出为 {formula:LaTeX}，写回仍是公式，外层格式和嵌套花括号都保留", () => {
  const html = '<span class="bold">上标，如</span><span class="bold formula" data-raw="x%5E%7B2%7D" contenteditable="false">\u{200b}</span>';
  const rich = htmlToRich(html);
  assert.equal(rich, "**上标，如{formula:x^{2}}**");
  const back = renderRichText(rich, () => assert.fail("没有关联"));
  assert.match(back, /<span class="bold formula" data-raw="x%5E%7B2%7D" contenteditable="false">[^<]*<\/span>/);
  assert.equal(htmlToRich(back), rich);
  // 公式里的格式符号、转义花括号原样保留，不被当成格式
  for (const latex of ["\\frac{a*b}{c_1}", "\\{x\\}", "[a](https://x.org) `c` ==d=="]) {
    const rendered = renderRichText(`前{formula:${latex}}后`, () => assert.fail("没有关联"));
    assert.equal(decodeURIComponent(rendered.match(/data-raw="([^"]*)"/)![1]), latex);
    assert.equal(htmlToRich(rendered), `前{formula:${latex}}后`);
  }
  // 节点开头的公式经过整篇读出和写回仍是公式
  const [{ children: [node] = [] }] = richOutline(markdownToOutline(docToMarkdown("T", [{ id: "a", text: back.replace(/^<span class="bold">上标，如<\/span>/, "") }])));
  assert.match(renderRichText(node.text, () => assert.fail("没有关联")), /class="bold formula" data-raw="x%5E%7B2%7D"/);
  // 字面文字、未配对的写法和代码里的写法都不是公式
  assert.equal(htmlToRich("<span>{formula:x}</span>"), "\\{formula:x}");
  for (const literal of ["\\{formula:x}", "{formula:x", "`{formula:x}`"]) {
    assert.doesNotMatch(renderRichText(literal, () => assert.fail("没有关联")), /formula"/);
  }
  // 属性顺序不同也能识别
  assert.equal(htmlToRich('<span data-raw="%5Cpm" class="formula">\u{200b}</span>'), "{formula:\\pm}");
});

test("嵌套斜体不产生重复 class，读出写回保持粗斜体；已存的重复 class 按一层读出", () => {
  const html = renderRichText("***a *b****", () => assert.fail("没有关联"));
  for (const [, classes] of html.matchAll(/class="([^"]*)"/g)) {
    const list = classes.split(" ").filter(Boolean);
    assert.equal(new Set(list).size, list.length, classes);
  }
  // 斜体两侧的空白读出时移到标记外（写入语法要求），文字和 b 的粗斜体不变
  const back = renderRichText(htmlToRich(html), () => assert.fail("没有关联"));
  assert.equal(htmlToText(back), htmlToText(html));
  assert.match(back, /<span class="bold italic">b<\/span>$/);
  assert.equal(htmlToRich('<span class="bold italic italic">b</span>'), "***b***");
});

test("本地图片路径含空格时明确报错，代码里的写法和描述不受影响", () => {
  assert.throws(() => splitImages("![a](/my pic.png)"), /路径含空格/);
  assert.throws(() => splitImages("前 ![截图](~/截图 1.png) 后"), /路径含空格/);
  assert.deepEqual(splitImages("`![a](/my pic.png)`"), { text: "`![a](/my pic.png)`", images: [] });
  assert.doesNotThrow(() => splitImages("![a](/my pic.png)", false));
  assert.deepEqual(splitImages("![a](/ok.png)"), { text: "", images: ["/ok.png"] });
  // 带链接标题的报不支持标题，不误报路径含空格
  assert.throws(() => splitImages('see ![x](/a.png "t")'), (error: Error) => /不支持链接标题/.test(error.message) && !/含空格/.test(error.message));
});

test("公式里的反引号和图片写法属于公式，不影响外面的代码，也不上传", () => {
  const html = renderRichText("{formula:a`b} and `c`", () => assert.fail("没有关联"));
  assert.equal(decodeURIComponent(html.match(/data-raw="([^"]*)"/)![1]), "a`b");
  assert.match(html, /class="codespan">c</);
  assert.deepEqual(splitImages("{formula:![a](/b.png)}"), { text: "{formula:![a](/b.png)}", images: [] });
  // 公式外的图片照常拆出
  assert.deepEqual(splitImages("{formula:x} ![a](/b.png)"), { text: "{formula:x}", images: ["/b.png"] });
});

test("无法写回的公式读出时明确标出，不悄悄变成普通文字", () => {
  const rich = htmlToRich(`<span class="formula" data-raw="${encodeURIComponent("a\\")}">\u{200b}</span>`);
  assert.match(rich, /⚠ 公式花括号不配对，无法写回/);
  assert.doesNotMatch(rich, /^\$/);
});

test("未闭合的本地图片写法很长时仍在线性时间内处理完", () => {
  const value = "![a](/" + " a".repeat(100_000);
  const started = performance.now();
  assert.deepEqual(splitImages(value), { text: value, images: [] });
  assert.ok(performance.now() - started < 200, "200 KB 单行应在 200ms 内处理完");
});

test("路径含括号或说明含方括号的含空格本地图片同样报错", () => {
  assert.throws(() => splitImages("![a](/Shot (1) x.png)"), /路径含空格/);
  assert.throws(() => splitImages("![a [b]](/my pic.png)"), /路径含空格/);
});

test("嵌在其他格式里的公式读出为公式，不降级成文字", () => {
  const html = '<span class="bold"><span class="formula" data-raw="x%5E%7B2%7D">\u{200b}</span>后</span>';
  assert.equal(htmlToRich(html), "**{formula:x^{2}}后**");
  // 外层只有公式时也不丢
  assert.equal(htmlToRich('<span class="bold"><span class="formula" data-raw="x">\u{200b}</span></span>'), "**{formula:x}**");
  assert.equal(htmlToRich('<span class="bold"><span class="formula" data-raw="x"></span></span>'), "**{formula:x}**");
});

test("表格行多出含空格本地图片的列时报列数错误", () => {
  assert.throws(() => markdownToOutline("| a | b |\n| --- | --- |\n| x | y | ![p](/my pic.png) |"), /列数超过表头/);
});
