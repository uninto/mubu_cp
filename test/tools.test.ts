import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "../src/tools.ts";
import type { MubuNode } from "../src/markdown.ts";
import { readTable } from "../src/table.ts";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
const handlers = new Map<string, Handler>();
registerTools({
  registerTool(name: string, _definition: unknown, handler: Handler) {
    handlers.set(name, handler);
  },
} as unknown as McpServer);

function stubApi(t: TestContext, route: (path: string, body: Record<string, unknown>) => unknown) {
  process.env.MUBU_JWT_TOKEN = "offline-test";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const data = route(new URL(url).pathname, JSON.parse(String(init.body)));
    return Response.json({ code: 0, data });
  });
}

test("目录和最近文档只有在接口返回有效列表时才报告为空", async t => {
  let data: unknown;
  stubApi(t, () => data);
  for (const name of ["mubu_list_docs", "mubu_recent"]) {
    // 目录列表首行是所在目录，这里只看条目部分
    const entries = async () => (await handlers.get(name)!({})).content[0].text.replace(/^目录：我的文档\n/, "");
    for (data of [{ other: [{}] }, { documents: [{}] }]) {
      await assert.rejects(handlers.get(name)!({}), /列表/);
    }
    data = { documents: [] };
    assert.equal(await entries(), "空");
    data = { documents: null, folders: null };
    assert.equal(await entries(), "空");
    data = { documents: [{ id: 123, name: "数字" }], folders: null };
    assert.match(await entries(), /^📄 123 \| 数字/);
  }
});

test("最近文档显示所在目录的完整路径，目录查不到时明确标出", async t => {
  let data: unknown = {
    folders: [
      { id: "A", name: "工作", folderId: "0" }, { id: "B", name: "", folderId: "A" },
      { id: "X", name: "环一", folderId: "Y" }, { id: "Y", name: "环二", folderId: "X" },
    ],
    documents: [
      { id: "d1", name: "深层", folderId: "B", updateTime: 5 }, { id: "d2", name: "根目录", folderId: "0", updateTime: 4 },
      { id: "d3", name: "孤儿", folderId: "Z", updateTime: 3 }, { id: "d4", name: "环", folderId: "X", updateTime: 2 },
      { id: "d5", name: "无字段", updateTime: 1 },
    ],
  };
  stubApi(t, () => data);
  const recent = async () => (await handlers.get("mubu_recent")!({})).content[0].text.split("\n").map(line => line.split(" | ").at(-1));
  assert.deepEqual(await recent(), [
    "我的文档 / 工作 / （无标题）", "我的文档", "目录未知（找不到文件夹 Z）", "目录未知（文件夹 X 的上级循环）", "目录未知",
  ]);
  // 响应里没有文件夹列表时，根目录照常显示，其他目录不能编造
  data = { documents: [{ id: "d1", name: "甲", folderId: "A" }, { id: "d2", name: "乙", folderId: "0" }] };
  assert.deepEqual(await recent(), ["目录未知（找不到文件夹 A）", "我的文档"]);
  data = { documents: [], folders: [{ name: "无 ID" }] };
  await assert.rejects(handlers.get("mubu_recent")!({}), /文件夹列表格式无效/);
});

test("目录列表首行给出所在目录，加密条目和加密文件夹里的条目都标（已加密）", async t => {
  const dir = [{ id: "B", name: "子", folderId: "A", encrypted: 1 }, { id: "A", name: "工作", folderId: "0", encrypted: 0 }];
  let data: unknown = { dir, folders: [{ id: "C", name: "孙", folderId: "B" }], documents: [{ id: "D", name: "文", folderId: "B" }] };
  stubApi(t, () => data);
  const list = async (folder_id?: string) => (await handlers.get("mubu_list_docs")!({ folder_id })).content[0].text.split("\n");
  const lines = await list("B");
  assert.equal(lines[0], "目录：我的文档 / 工作 / 子");
  assert.match(lines[1], /^📁 C \| 孙（已加密） \|/);
  assert.match(lines[2], /^📄 D \| 文（已加密） \|/);
  data = { dir: [{ id: "A", name: "工作", folderId: "0" }], folders: [], documents: [{ id: "D", name: "锁", encrypted: 1 }, { id: "E", name: "开", encrypted: 0 }] };
  const plain = await list("A");
  assert.deepEqual([plain[0], plain[1].split(" | ")[1], plain[2].split(" | ")[1]], ["目录：我的文档 / 工作", "锁（已加密）", "开"]);
  data = { folders: [], documents: [] };
  assert.deepEqual(await list(), ["目录：我的文档", "空"]);

  data = {
    folders: [{ id: "A", name: "保险箱", folderId: "0", encrypted: 1 }],
    documents: [{ id: "d1", name: "箱内", folderId: "A", updateTime: 3 }, { id: "d2", name: "自锁", folderId: "0", encrypted: 1, updateTime: 2 },
      { id: "d3", name: "普通", folderId: "0", encrypted: 0, updateTime: 1 }],
  };
  const recent = (await handlers.get("mubu_recent")!({})).content[0].text.split("\n").map(line => line.split(" | ")[1]);
  assert.deepEqual(recent, ["箱内（已加密）", "自锁（已加密）", "普通"]);

  data = { documents: [{ id: "S", name: "密", encrypted: 1, paths: [{ id: "0", name: "我的文档" }] }, { id: "T", name: "明", encrypted: 0 }], folders: [] };
  const found = (await handlers.get("mubu_search")!({ query: "密" })).content[0].text;
  assert.match(found, /^📄 S \| 密（已加密） \|.*目录：我的文档/);
  assert.match(found, /📄 T \| 明( \||$)/m);
});

test("搜索不能把未知响应当作无结果，也不能用缺失的 ID 求交集", async t => {
  let data: unknown;
  stubApi(t, () => data);
  for (data of [{ unexpected: [{}] }, { documents: [{ name: "甲" }] }, { folders: {} }]) {
    await assert.rejects(handlers.get("mubu_search")!({ query: "甲 乙" }), /搜索结果/);
  }
  for (data of [{ documents: [] }, { folders: [] }, { list: [] }, { results: [] }, { documents: [], folders: null }]) {
    assert.match((await handlers.get("mubu_search")!({ query: "甲" })).content[0].text, /^无结果（新建或改名后几秒内可能搜不到/);
  }
});

test("多词搜索包含非相邻匹配，排除只匹配部分词的结果，标题完全匹配排在最前", async (t) => {
  const documents = [
    { id: "B", name: "项目年度计划" }, { id: "A", name: "项目 计划" }, { id: "C", name: "项目资料" },
  ];
  stubApi(t, (_path, { keywords }) => ({
    documents: documents.filter(({ name }) => name.includes(String(keywords))),
    folders: [{ id: "C", name: "计划目录" }].filter(({ name }) => name.includes(String(keywords))),
  }));
  const result = await handlers.get("mubu_search")!({ query: "项目 计划" });
  assert.deepEqual(result.content[0].text.split("\n").map((line) => line.split(" | ")[0]), ["📄 A", "📄 B"]);
});

test("搜索按标题匹配程度取前 20 条，同等匹配保留原顺序并给出剩余数", async t => {
  const bodyHits = Array.from({ length: 21 }, (_, i) => ({
    id: String(i), name: `记录 ${i}`, snippet: "项目进度和计划",
  }));
  stubApi(t, () => ({
    documents: [
      { id: "Z", name: "项目季度计划" }, ...bodyHits, { id: "A", name: "项目年度计划" },
    ],
    folders: [{ id: "F", name: "项目计划归档" }, { id: "E", name: "项目 计划" }],
  }));
  const result = await handlers.get("mubu_search")!({ query: "项目 计划" });
  const lines = result.content[0].text.split("\n");
  assert.equal(lines.pop(), "…另有 5 条未显示，请换更具体的关键词");
  assert.deepEqual(lines.map(line => line.split(" | ")[0]), [
    "📁 E", "📄 Z", "📄 A", "📁 F", ...bodyHits.slice(0, 16).map(({ id }) => `📄 ${id}`),
  ]);
});

test("多词搜索分别按文档和文件夹的 ID 求交集", async t => {
  const shared = { id: "S", name: "项目计划" };
  const swapped = { id: "X", name: "项目 计划" };
  stubApi(t, (_path, { keywords }) => keywords === "项目"
    ? { documents: [swapped, shared], folders: [shared] }
    : { documents: [shared], folders: [swapped, shared] });
  const result = await handlers.get("mubu_search")!({ query: "项目 计划" });
  assert.deepEqual(result.content[0].text.split("\n"), ["📄 S | 项目计划", "📁 S | 项目计划"]);
});

test("搜索摘要保留原始关键词，在 Unicode 大小写转换后仍截到命中处", async t => {
  let snippet = "";
  stubApi(t, () => ({ documents: [{ id: "A", name: "文档", snippet }] }));
  for (const [query, match] of [["İ", "İ"], ["İ", "i\u0307"], ["k", "K"], ["𐐨", "𐐀"]]) {
    snippet = "甲".repeat(121) + match;
    const result = await handlers.get("mubu_search")!({ query });
    assert.ok(result.content[0].text.endsWith(match), query);
  }
});

test("任一关键词无结果时整体无结果", async (t) => {
  stubApi(t, (_path, { keywords }) => ({ documents: keywords === "乙" ? [] : [{ id: "A", name: "甲乙丙" }] }));
  const result = await handlers.get("mubu_search")!({ query: "甲 乙 丙" });
  assert.match(result.content[0].text, /^无结果（新建或改名后/);
});

test("30 词搜索全部并发派发，同时进行的请求不超过队列上限 6 个", async (t) => {
  const words = Array.from({ length: 30 }, (_, index) => `词${index + 1}`);
  const query = words.join(" ");
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  let missing: string | undefined = words[3];
  process.env.MUBU_JWT_TOKEN = "offline-test";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { keywords } = JSON.parse(String(init.body)) as { keywords: string };
    calls.push(keywords);
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    const documents = keywords === missing ? [] : [{ id: "A", name: query, snippet: keywords }];
    return Response.json({ code: 0, data: { documents } });
  });
  const search = () => handlers.get("mubu_search")!({ query });
  assert.match((await search()).content[0].text, /^无结果（新建或改名后/);
  assert.deepEqual({ count: calls.length, peak }, { count: 30, peak: 6 });
  assert.deepEqual(calls.splice(0), words);

  missing = undefined;
  peak = 0;
  assert.equal((await search()).content[0].text, `📄 A | ${query} | 词1`);
  assert.deepEqual({ count: calls.length, peak }, { count: 30, peak: 6 });
  assert.deepEqual(calls, words);
});

test("多词搜索仍检查后续关键词，保留第一个关键词的摘要", async (t) => {
  const calls: unknown[] = [];
  stubApi(t, (_path, { keywords }) => {
    calls.push(keywords);
    return { documents: [{ id: "A", name: "甲乙丙丁", snippet: String(keywords) },
      ...(keywords === "丁" ? [] : [{ id: "B", name: "甲乙丙" }])] };
  });
  const result = await handlers.get("mubu_search")!({ query: "甲 乙 丙 丁 甲" });
  assert.equal(result.content[0].text, "📄 A | 甲乙丙丁 | 甲");
  assert.deepEqual(calls, ["甲", "乙", "丙", "丁"]);
});

test("需要搜索的后续关键词请求失败时保留错误", async (t) => {
  stubApi(t, (_path, { keywords }) => {
    if (keywords === "丁") throw new Error("请求超时");
    return { documents: [{ id: "A", name: "甲乙丙丁" }] };
  });
  await assert.rejects(handlers.get("mubu_search")!({ query: "甲 乙 丙 丁" }), /请求超时/);
});

test("拒绝负的文档分页偏移量时不请求幕布", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => {
    calls.push(path);
    return { name: "文档", baseVersion: 0 };
  });
  await assert.rejects(handlers.get("mubu_get_doc")!({ doc_id: "D", offset: -1 }), /offset 必须是非负整数/);
  assert.deepEqual(calls, []);
});

test("批量删除只预检、提交和统计各类型的唯一 ID", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path, body) => {
    calls.push(path);
    if (path.endsWith("/edit/get")) return { name: "文档" };
    if (path.endsWith("/list/get")) return { dir: [{ id: "A", deleted: 0 }] };
    assert.deepEqual(body, { docs: ["A"], folders: ["A"], password: "" });
    return {};
  });
  const result = await handlers.get("mubu_batch_delete")!({ doc_ids: ["A", "A"], folder_ids: ["A", "A"] });
  assert.equal(result.content[0].text, "已批量删除 2 项");
  assert.equal(calls.length, 3);
});

test("根目录和空 ID 不能作改名、移动的源文件夹", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => { calls.push(path); return {}; });
  for (const id of ["0", ""]) {
    await assert.rejects(handlers.get("mubu_rename")!({ type: "folder", id, name: "新名称" }));
    await assert.rejects(handlers.get("mubu_move")!({ type: "folder", id, target_folder_id: "0" }));
  }
  assert.deepEqual(calls, []);
});

test("移动文件夹前拒绝空白目标、自身和下级目录", async (t) => {
  const moves: unknown[] = [];
  stubApi(t, (path, body) => {
    if (path.endsWith("/drag")) {
      moves.push(body);
      return {};
    }
    if (body.folderId === "B") return { dir: [{ id: "A" }, { id: "中间" }, { id: "B" }] };
    return { dir: [{ id: body.folderId }] };
  });
  const move = (target_folder_id: string) => handlers.get("mubu_move")!({ type: "folder", id: "A", target_folder_id });
  for (const [target, error] of [["", /不能为空/], ["  ", /不能为空/], ["A", /自身/], ["B", /子目录/]] as const) {
    await assert.rejects(move(target), error);
  }
  assert.deepEqual(moves, []);
});

test("移动对象的源检查失败时不查询目标目录", async (t) => {
  const calls: unknown[] = [];
  stubApi(t, (_path, { folderId }) => {
    calls.push(folderId);
    return { dir: [] };
  });
  await assert.rejects(handlers.get("mubu_move")!({ type: "folder", id: "A", target_folder_id: "B" }), /找不到文件夹 A/);
  assert.deepEqual(calls, ["A"]);
});

test("文件夹可以移动到根目录或其他分支的目录", async (t) => {
  const targets: unknown[] = [];
  stubApi(t, (path, body) => {
    if (path.endsWith("/drag")) {
      targets.push(body.folderId);
      return {};
    }
    return { dir: [{ id: body.folderId }] };
  });
  for (const target_folder_id of ["0", "C"]) {
    await handlers.get("mubu_move")!({ type: "folder", id: "A", target_folder_id });
  }
  assert.deepEqual(targets, ["0", "C"]);
});

test("混入根目录的批量删除不能向幕布提交任何删除请求", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => { calls.push(path); return { name: "保留的文档" }; });
  await assert.rejects(handlers.get("mubu_batch_delete")!({ doc_ids: ["D"], folder_ids: ["0"] }), /根目录/);
  assert.ok(!calls.includes("/v3/api/list/batch_delete"));
});

test("初始 Markdown 中的非法日期、链接、本地关联和损坏图片在创建前报错", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => {
    calls.push(path);
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/create_doc")) return { id: "D" };
    return { baseVersion: 0, definition: {} };
  });
  const examples: [string, RegExp][] = [
    ["- 计划\n  - {due:2026-02-30} 提交", /日期不存在/],
    ["- 资料\n  > [附件](ftp://example.org/file)", /链接只支持/],
    ["- 参见 [[缺少的节点]]", /找不到关联目标/],
    ["- 重名\n- 重名\n- 参见 [[重名]]", /同名/],
    ["- ![图](/dev/null)", /图片/],
  ];
  for (const [content, message] of examples) {
    await assert.rejects(handlers.get("mubu_create_doc")!({ name: "测试", content_format: "markdown", content }), message);
    assert.ok(!calls.some((path) => path.endsWith("/create_doc")), "非法正文不能留下空文档");
  }
});

test("提交成功且另有版本时，确认目标并提示其他节点正文变化，不重发", async t => {
  let version = 1;
  const nodes: MubuNode[] = [{ id: "B", text: "周一" }];
  const events: string[] = [];
  stubApi(t, (path, body) => {
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/edit/get")) return { baseVersion: version, definition: { nodes } };
    assert.ok(path.endsWith("/events"));
    const [event] = body.events as [{ name: string; created?: { node: MubuNode }[]; updated?: { updated: MubuNode }[] }];
    events.push(event.name);
    if (event.created) nodes.push(event.created[0].node);
    else if (event.updated) Object.assign(nodes[1], event.updated[0].updated);
    else nodes.pop();
    version += 2;
    nodes[0].text = "他人正文" + version;
    return {};
  });
  for (const [name, args, status] of [
    ["mubu_write_doc", { text: "草案" }, "已写入"],
    ["mubu_update_node", { target: "草案", text: "定稿" }, "已修改"],
    ["mubu_delete_node", { target: "定稿" }, "已删除 1 个节点"],
  ] as const) {
    const result = await handlers.get(name)!({ doc_id: "D", ...args });
    const message = result.content[0].text;
    assert.ok(message.startsWith(status));
    assert.match(message, /其他节点.*B.*正文.*变化/);
    assert.doesNotMatch(message, /未确认|他人正文/);
  }
  assert.deepEqual(events, ["create", "update", "delete"]);
});

test("新建、整表修改和读取使用原生表格，非表格内容不能覆盖表格，纯文本追加不转换", async t => {
  const nodes: MubuNode[] = [];
  stubApi(t, (path, body) => {
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/create_doc")) return { id: "D" };
    if (path.endsWith("/edit/get")) return { name: "记录", baseVersion: nodes.length, definition: { nodes } };
    if (path.endsWith("/events")) {
      const [event] = body.events as [{ created?: { node: MubuNode }[]; updated?: { updated: MubuNode }[] }];
      if (event.created) nodes.push(...event.created.map(entry => entry.node));
      if (event.updated) Object.assign(nodes[0], event.updated[0].updated);
      return {};
    }
    assert.fail("单元格不可触发上传或外部关联请求 " + path);
  });
  const content = "| 路段 | 说明 |\n| --- | --- |\n| 木栈道 | ![图](/tmp/未上传.png) |";
  await handlers.get("mubu_create_doc")!({ name: "记录", content_format: "markdown", content });
  assert.equal(nodes.length, 1);
  assert.deepEqual(readTable(nodes[0].text), [["路段", "说明"], ["木栈道", "![图](/tmp/未上传.png)"]]);
  const target = "id:" + nodes[0].id;
  const text = content.replace("![图](/tmp/未上传.png)", "[[other#节点]]");
  await handlers.get("mubu_update_node")!({ doc_id: "D", target, text });
  assert.equal(readTable(nodes[0].text)?.[1][1], "[[other#节点]]");
  const result = await handlers.get("mubu_get_doc")!({ doc_id: "D" });
  assert.ok(result.content[0].text.includes(text));
  await handlers.get("mubu_update_node")!({ doc_id: "D", target, text: "{h2} [ ] " + text });
  assert.equal(readTable(nodes[0].text)?.[1][1], "[[other#节点]]");
  assert.equal(nodes[0].taskStatus, 1);
  assert.equal(nodes[0].heading, 2);
  const paragraph = "第一段\n\n| 甲 |\n| --- |\n| 乙 | 丙 |";
  const before = nodes[0].text;
  await assert.rejects(handlers.get("mubu_update_node")!({ doc_id: "D", target, text: paragraph }), /目标是表格节点/);
  assert.equal(nodes[0].text, before, "表格不能被非表格内容静默覆盖");
  await handlers.get("mubu_write_doc")!({ doc_id: "D", text: content });
  assert.equal(nodes[1].text, "<span>" + content + "</span>");
});

test("从创建到修改、读取：描述里的本地图片保留说明和路径，网络图片仍是链接", async (t) => {
  let version = 0;
  const nodes: MubuNode[] = [];
  stubApi(t, (path, body) => {
    switch (path) {
      case "/v3/api/user/info": return { id: "M" };
      case "/v3/api/list/create_doc": return { id: "D" };
      case "/v3/api/document/edit/get": return { name: "说明", baseVersion: version, definition: { nodes } };
      case "/v3/api/colla/events": {
        const [event] = body.events as [{ created?: { node: MubuNode }[]; updated?: { updated: MubuNode }[] }];
        if (event.created) nodes.push(...event.created.map((entry) => entry.node));
        if (event.updated) Object.assign(nodes[0], event.updated[0].updated);
        version++;
        return {};
      }
      default: assert.fail(`出现意外请求 ${path}`);
    }
  });
  await handlers.get("mubu_create_doc")!({
    name: "说明", content_format: "markdown",
    content: "- 见 [[附录]]\n  > ![草图](/未创建的文件.png)\n- 附录",
  });
  assert.ok(nodes[0].text?.includes(`data-node="${nodes[1].id}"`));
  assert.match(nodes[0].note!, /草图.*\/未创建的文件\.png/);
  assert.doesNotMatch(nodes[0].note!, /<a\b/);
  await handlers.get("mubu_update_node")!({
    doc_id: "D", target: `id:${nodes[0].id}`, text: "定稿",
    note: "![图](~/最终图.png) 和 ![网页](https://example.org/figure.png)",
  });
  assert.match(nodes[0].note!, /图.*~\/最终图\.png/);
  assert.match(nodes[0].note!, /href="https:\/\/example\.org\/figure\.png"/);
  const read = await handlers.get("mubu_get_doc")!({ doc_id: "D" });
  assert.match(read.content[0].text, /定稿\n  > .*最终图\.png.*\[网页\]\(https:\/\/example\.org\/figure\.png\)/);
});

test("mubu_rename 按类型调用文档或文件夹的重命名接口", async t => {
  const posts: [string, unknown][] = [];
  stubApi(t, (path, body) => {
    posts.push([path, body]);
    if (path.endsWith("/edit/get")) return { name: "旧文档" };
    if (path.endsWith("/list/get")) return { dir: [{ id: "F" }] };
    return {};
  });
  assert.equal((await handlers.get("mubu_rename")!({ type: "doc", id: "D", name: "新文档" })).content[0].text, "文档已重命名为：新文档");
  assert.equal((await handlers.get("mubu_rename")!({ type: "folder", id: "F", name: "新目录" })).content[0].text, "文件夹已重命名为：新目录");
  assert.deepEqual(posts.filter(([path]) => path.includes("rename")), [
    ["/v3/api/list/rename_doc", { documentId: "D", name: "新文档" }],
    ["/v3/api/list/rename_folder", { id: "F", folderId: "F", name: "新目录" }],
  ]);
});

test("初始正文的跨文档关联在创建前校验，目标不存在时不留下空文档", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path, body) => {
    calls.push(path);
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/create_doc")) return { id: "NEW" };
    return { baseVersion: 0, definition: { nodes: body.docId === "other" ? [{ id: "x", text: "<span>有的节点</span>" }] : [] } };
  });
  await assert.rejects(handlers.get("mubu_create_doc")!({ name: "t", content_format: "markdown", content: "- 见 [[other#没有的节点]]" }), /找不到关联目标/);
  assert.ok(!calls.some((path) => path.endsWith("/create_doc")), "关联目标不存在不能留下空文档");
});

// 图片在建文档前就核对（见"新建文档前先检查幕布图片"），建好后正文仍可能被幕布明确拒绝
test("文档已建好但幕布明确拒绝正文时，提示正文未写入而不是未确认，不重发", async (t) => {
  const calls: string[] = [];
  process.env.MUBU_JWT_TOKEN = "offline-test";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/events")) return Response.json({ code: 1, msg: "拒绝" });
    const data = path.endsWith("/info") ? { id: "M" } : path.endsWith("/create_doc") ? { id: "NEW" } : { baseVersion: 0, definition: { nodes: [] } };
    return Response.json({ code: 0, data });
  });
  await assert.rejects(handlers.get("mubu_create_doc")!({ name: "t", content_format: "markdown", content: "- 甲" }),
    (error: Error) => /文档已创建，ID: NEW；初始正文未写入/.test(error.message));
  assert.equal(calls.filter((path) => path.endsWith("/events")).length, 1);
});

test("新建文件夹先确认父文件夹存在，并从两种返回格式取新 ID", async (t) => {
  const calls: string[] = [];
  let created: unknown = { folder: { id: "F1" } };
  stubApi(t, (path, body) => {
    calls.push(path);
    if (path.endsWith("/create_folder")) return created;
    return { folders: [], documents: [], dir: body.folderId === "missing" ? [] : [{ id: body.folderId, deleted: 0, name: "f" }] };
  });
  const create = (args: Record<string, unknown>) => handlers.get("mubu_create_folder")!(args);
  assert.equal((await create({ folder_id: "P", name: "新" })).content[0].text, "文件夹已创建，ID: F1");
  created = { id: "F2" };
  assert.equal((await create({ name: "新" })).content[0].text, "文件夹已创建，ID: F2");
  created = null;
  await assert.rejects(create({ name: "新" }), /未返回新文件夹 ID/);
  const before = calls.filter((path) => path.endsWith("/create_folder")).length;
  await assert.rejects(create({ folder_id: "missing", name: "新" }), /找不到文件夹 missing/);
  await assert.rejects(create({ name: "  " }), /名称不能为空/);
  assert.equal(calls.filter((path) => path.endsWith("/create_folder")).length, before, "父文件夹不存在或名称为空时不能新建");
});

test("复制文档先确认源文档存在；没拿到新 ID 时不报错，免得重试多出副本", async (t) => {
  const calls: string[] = [];
  let copied: unknown = { doc: { id: "C1" } };
  stubApi(t, (path, body) => {
    calls.push(path);
    if (path.endsWith("/copy_doc")) return copied;
    return body.docId === "missing" ? null : { name: "源" };
  });
  const copy = (doc_id: string) => handlers.get("mubu_copy_doc")!({ doc_id });
  assert.equal((await copy("D")).content[0].text, "文档已复制，新文档 ID: C1");
  for (const [data, id] of [[{ docId: "C2" }, "C2"], [{ id: "C3" }, "C3"]] as const) {
    copied = data;
    assert.equal((await copy("D")).content[0].text, `文档已复制，新文档 ID: ${id}`);
  }
  copied = null;
  assert.match((await copy("D")).content[0].text, /未返回新文档 ID，请用 mubu_recent 查看/);
  const before = calls.filter((path) => path.endsWith("/copy_doc")).length;
  await assert.rejects(copy("missing"));
  assert.equal(calls.filter((path) => path.endsWith("/copy_doc")).length, before, "源文档不存在时不能复制");
});

test("新建文档和重命名拒绝空白名称，不发出请求", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => { calls.push(path); return { name: "d", folders: [], documents: [], dir: [{ id: "F", deleted: 0, name: "f" }] }; });
  await assert.rejects(handlers.get("mubu_create_doc")!({ name: "" }), /名称不能为空/);
  await assert.rejects(handlers.get("mubu_rename")!({ type: "doc", id: "D", name: " \t" }), /名称不能为空/);
  await assert.rejects(handlers.get("mubu_rename")!({ type: "folder", id: "F", name: "" }), /名称不能为空/);
  assert.deepEqual(calls, []);
});

test("列表里名称为空或缺失的条目显示为（无标题）", async (t) => {
  stubApi(t, () => ({ folders: [{ id: "F", name: "" }], documents: [{ id: "D" }] }));
  const listed = (await handlers.get("mubu_list_docs")!({})).content[0].text;
  assert.match(listed, /F \| （无标题） \|/);
  assert.match(listed, /D \| （无标题） \|/);
});

test("建文档前先确认父目录再校验正文（校验会上传图片），校验完成前不建文档", async (t) => {
  process.env.MUBU_JWT_TOKEN = "offline-test";
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    calls.push(path.endsWith("/edit/get") ? `edit/get:${body.docId}` : path.replace("/v3/api/", ""));
    if (path.endsWith("/edit/get")) {
      await gate;
      return Response.json({ code: 0, data: { baseVersion: 0, definition: { nodes: [{ id: "x", text: "<span>目标</span>" }] } } });
    }
    if (path.endsWith("/list/get")) return Response.json({ code: 0, data: { folders: [], documents: [], dir: [{ id: "F", name: "f", folderId: "0" }] } });
    return Response.json({ code: 0, data: path.endsWith("/info") ? { id: "M" } : {} });
  });
  const pending = handlers.get("mubu_create_doc")!({ name: "t", folder_id: "F", content_format: "markdown", content: "- 见 [[other#目标]]" });
  for (let i = 0; i < 100 && !calls.includes("edit/get:other"); i++) await new Promise((resolve) => setImmediate(resolve));
  // 父目录检查在前，关联文档还没读完时不能建文档
  assert.ok(calls.indexOf("list/get") < calls.indexOf("edit/get:other"), calls.join(","));
  assert.ok(!calls.includes("list/create_doc"));
  release();
  await assert.rejects(pending, /未返回新文档 ID/);
  assert.ok(calls.includes("list/create_doc"));
});

test("新建文档后直接按版本 0 提交初始正文，只在提交后回读一次", async (t) => {
  const calls: string[] = [];
  const created: unknown[] = [];
  stubApi(t, (path, body) => {
    calls.push(path.endsWith("/edit/get") ? `read:${body.docId}` : path.split("/").pop()!);
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/create_doc")) return { id: "NEW" };
    if (path.endsWith("/edit/get")) return { baseVersion: 1, definition: { nodes: created } };
    if (path.endsWith("/events")) {
      assert.equal(body.version, 0);
      created.push(...(body.events as { created: { node: unknown }[] }[])[0].created.map((entry) => entry.node));
    }
    return {};
  });
  await handlers.get("mubu_create_doc")!({ name: "t", content_format: "markdown", content: "- 甲" });
  assert.deepEqual(calls.filter((c) => c === "read:NEW" || c === "events"), ["events", "read:NEW"]);
});

test("建文档时跨文档关联的目标文档只读一次", async (t) => {
  const reads: string[] = [];
  stubApi(t, (path, body) => {
    if (path.endsWith("/info")) return { id: "M" };
    if (path.endsWith("/create_doc")) return { id: "NEW" };
    if (path.endsWith("/edit/get")) {
      reads.push(String(body.docId));
      return body.docId === "other" ? { baseVersion: 0, definition: { nodes: [{ id: "x", text: "<span>目标</span>" }] } }
        : { baseVersion: reads.filter((id) => id === "NEW").length - 1, definition: { nodes: created } };
    }
    created.push(...(body.events as { created: { node: unknown }[] }[])[0].created.map((entry) => entry.node));
    return {};
  });
  const created: unknown[] = [];
  await handlers.get("mubu_create_doc")!({ name: "t", content_format: "markdown", content: "- 见 [[other#目标]]" });
  assert.equal(reads.filter((id) => id === "other").length, 1);
});


test("text 格式追加空字符串时报错，不发请求", async (t) => {
  const calls: string[] = [];
  stubApi(t, (path) => { calls.push(path); return {}; });
  await assert.rejects(handlers.get("mubu_write_doc")!({ doc_id: "D", text: "" }), /内容为空/);
  assert.deepEqual(calls, []);
  // 只有描述时仍可写入，不报内容为空
  await assert.rejects(handlers.get("mubu_write_doc")!({ doc_id: "D", text: "", note: "补充" }), (error: Error) => !/内容为空/.test(error.message));
});

test("父目录不存在时不上传本地图片", async (t) => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/mubu-img-");
  writeFileSync(dir + "/a.gif", Buffer.from("R0lGODdhAQABAIAAAAAAAAAAACH5BAkAAAAALAAAAAABAAEAAAICRAEAOw==", "base64"));
  const calls: string[] = [];
  stubApi(t, (path) => { calls.push(path); return path.endsWith("/info") ? { id: "M" } : { folders: [], documents: [] }; });
  await assert.rejects(handlers.get("mubu_create_doc")!({ folder_id: "bad", name: "t", content: `- ![a](${dir}/a.gif)`, content_format: "markdown" }));
  assert.ok(!calls.some((path) => path.endsWith("/upload_img_base64")), calls.join(","));
});

test("新建文档前先检查幕布图片、上传本地图片，失败时不建文档", async (t) => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/mubu-img-");
  const gif = Buffer.from("R0lGODdhAQABAIAAAAAAAAAAACH5BAkAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
  writeFileSync(dir + "/a.gif", gif);
  process.env.MUBU_JWT_TOKEN = "offline-test";
  for (const [content, failure] of [
    ["- 图 ![x](https://document-image.imubu.com/missing.png)", /HTTP 404/],
    [`- 图 ![x](${dir}/a.gif)`, /上传被拒/],
  ] as const) {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/missing.png") return new Response(null, { status: 404 });
      if (path.endsWith("/upload_img_base64")) return Response.json({ code: 1, msg: "上传被拒" });
      if (path.endsWith("/info")) return Response.json({ code: 0, data: { id: "M" } });
      return Response.json({ code: 0, data: { id: "NEW" } });
    });
    await assert.rejects(handlers.get("mubu_create_doc")!({ name: "t", content, content_format: "markdown" }), failure);
    assert.ok(!calls.some((path) => path.endsWith("/create_doc")), calls.join(","));
    t.mock.restoreAll();
  }
});
