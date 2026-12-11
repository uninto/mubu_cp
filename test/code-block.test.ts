// 代码块写成带换行的纯文本节点：写入、读出、再写回都一致
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { docToMarkdown, markdownToOutline, richOutline, type MubuNode } from "../src/markdown.ts";
import { appendOutlineNodes, updateNode } from "../src/mubu-client.ts";
import { renderRichText } from "../src/rich.ts";

/** 模拟一篇文档：追加和修改都直接作用在 nodes 上 */
function stubDoc(t: TestContext, nodes: MubuNode[]) {
  process.env.MUBU_JWT_TOKEN = "test-token";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/edit/get")) return Response.json({ code: 0, data: { baseVersion: 1, definition: { nodes } } });
    const [event] = JSON.parse(String(init.body)).events;
    if (event.created) nodes.push(...event.created.map((item: { node: MubuNode }) => item.node));
    else Object.assign(nodes.find(node => node.id === event.updated[0].updated.id)!, event.updated[0].updated);
    return Response.json({ code: 0, data: {} });
  });
}

const write = async (t: TestContext, markdown: string) => {
  const nodes: MubuNode[] = [];
  stubDoc(t, nodes);
  await appendOutlineNodes("D", richOutline(markdownToOutline(markdown)), "U");
  return nodes;
};
/** 读出再写回一次，返回第二次写入的节点 */
const roundTrip = async (t: TestContext, nodes: MubuNode[]) => {
  const markdown = docToMarkdown("T", nodes).replace(/^# T\n+/, "");
  return write(t, markdown);
};
const plain = (html?: string) => html?.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

test("代码首尾的空白行不写入，写入结果与读出一致", async (t) => {
  const [node] = await write(t, "```\n\n第一行\n\t\n\n```");
  assert.equal(plain(node.text), "第一行");
});

test("代码块下的描述照常解析格式", async (t) => {
  const [node] = await write(t, "- ```\n  x\n  ```\n  > **说明** [[x]]");
  assert.equal(plain(node.text), "x");
  assert.match(node.note ?? "", /class="bold"[^>]*>说明</);
  assert.match(node.note ?? "", /mention/);
});

test("列表项里未闭合的围栏在列表项结束时结束，不吞掉后面的节点", () => {
  const items = richOutline(markdownToOutline("- ```\n  x\n- 后文\n\n正文"));
  assert.deepEqual(items.map(item => item.text), ["x", "后文", "正文"]);
  const [parent, next] = richOutline(markdownToOutline("- 父\n  - ```\n    x\n  - 同级\n- 后文"));
  assert.deepEqual(parent.children!.map(item => item.text), ["x", "同级"]);
  assert.equal(next.text, "后文");
  // 顶层未闭合的围栏按 Markdown 规则延续到文末
  assert.deepEqual(richOutline(markdownToOutline("```\nx\n- 也是代码")).map(item => item.text), ["x\n- 也是代码"]);
});

test("列表项里正文没缩进的代码块照常闭合，代码缩进不丢", () => {
  const items = richOutline(markdownToOutline("- ```py\ndef f():\n    return 1\n```\n- 后文"));
  assert.deepEqual(items.map(item => [item.text, item.code]), [["def f():\n    return 1", true], ["后文", undefined]]);
  // 正文按列表缩进、结尾围栏却顶格时，仍去掉列表缩进
  const [mixed] = richOutline(markdownToOutline("- ```py\n  def f():\n      return 1\n```"));
  assert.equal(mixed.text, "def f():\n    return 1");
});

test("修改节点时代码块同样写成纯文本，多行行内代码仍是行内代码", async (t) => {
  const nodes: MubuNode[] = [{ id: "A", text: "<span>旧</span>" }];
  stubDoc(t, nodes);
  await updateNode("D", "id:A", "```js\nconst a = **1**;\n```", undefined, "U");
  assert.equal(plain(nodes[0].text), "const a = **1**;");
  assert.doesNotMatch(nodes[0].text!, /codespan|bold/);
  // 照抄 get_doc 读出的多行行内代码（去掉续行缩进）
  for (const inline of ["```第一行\n包含``符号```", "```第一行\n包含``符号\n\\```"]) {
    await updateNode("D", "id:A", inline, undefined, "U");
    assert.equal(nodes[0].text, renderRichText(inline, () => assert.fail("没有关联")), inline);
    assert.match(nodes[0].text!, /codespan/);
  }
});

test("Markdown 写入的节点启用格式，代码块写成纯文本，内部不解析格式", () => {
  const [code, item] = richOutline(markdownToOutline("```\n**x**\n```\n- **y**"));
  assert.deepEqual([code.text, code.code], ["**x**", true]);
  assert.deepEqual([item.rich, item.code], [true, undefined]);
});

test("代码块写成带换行的纯文本节点：去掉围栏、语言标记和首尾空行，保留换行和代码缩进，只去掉列表缩进，内部语法不解析", () => {
  const cases: [string, string][] = [
    ["```js\nconst a = 1;\n  缩进行\n```", "const a = 1;\n  缩进行"],
    ["- ```md\n  示例 ```\n  ![示意图](/tmp/demo.png)\n  ```", "示例 ```\n![示意图](/tmp/demo.png)"],
    ["~~~\r\n**x** #标签\r\n~~~", "**x** #标签"],
    ["```\n```", ""],
    ["```\n    整体缩进\n```", "    整体缩进"],
    ["```\n    x\n    ```", "    x"],
    ["- ```py\n  def f():\n      return 1\n  ```", "def f():\n    return 1"],
    ["  ```\n    相对围栏缩进两格\n  ```", "  相对围栏缩进两格"],
    ["- ```py\n\tdef f():\n\t\treturn 1\n\t```", "def f():\n\treturn 1"],
  ];
  for (const [md, text] of cases) {
    const [item] = richOutline(markdownToOutline(md + "\n- 后文"));
    assert.deepEqual([item.text, item.code, item.images], [text, true, undefined], md);
  }
  const [parent] = richOutline(markdownToOutline("- 父节点\n  - ```\n    x\n    ```"));
  assert.deepEqual([parent.children![0].text, parent.children![0].code], ["x", true]);
  const [tabParent] = richOutline(markdownToOutline("- 父\n\t- ```\n\t\tx\n\t\t\ty\n\t\t```"));
  assert.equal(tabParent.children![0].text, "x\n\ty");
  // 未闭合的围栏延续到文末
  assert.deepEqual(richOutline(markdownToOutline("- ```md\n  未闭合")).map(item => item.text), ["未闭合"]);
});

test("代码块写入后的纯文本读出再写回不变", () => {
  for (const body of [
    "function f() {\n  - 不是列表\n  # 不是标题\n\treturn **a** `b` [[c]];\n}",
    "```js\n旧版写入的带围栏文字\n```",
    "前文\n```\n中间\n```",
  ]) {
    const html = `<span>${body}</span>`;
    const [again] = richOutline(markdownToOutline(docToMarkdown("T", [{ text: html }])))[0].children!;
    assert.equal(again.rich ? renderRichText(again.text, () => assert.fail("没有关联")) : `<span>${again.text}</span>`, html, body);
  }
});
