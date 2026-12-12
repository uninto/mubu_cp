import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { docToMarkdown, IMAGE_HOST, markdownToOutline, richOutline, type MubuNode } from "../src/markdown.ts";
import { readTable, renderTable } from "../src/table.ts";
import { appendOutlineNodes, deleteNode, findNode, mentionResolver, UnconfirmedWrite, updateNode, validateNewOutline } from "../src/mubu-client.ts";

function stubFetch(t: TestContext, route: (path: string, body: string) => Response) {
  const previousFetch = globalThis.fetch;
  const previousToken = process.env.MUBU_JWT_TOKEN;
  process.env.MUBU_JWT_TOKEN = "test-token";
  globalThis.fetch = async (url, init) => route(new URL(String(url)).pathname, String(init?.body));
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.MUBU_JWT_TOKEN;
    else process.env.MUBU_JWT_TOKEN = previousToken;
  });
}

const success = (data?: object) => Response.json({ code: 0, data });
const gif = Buffer.from("R0lGODdhAQABAIAAAAAAAAAAACH5BAkAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");

test("带标记和附件的表格追加后可按读出的整表修改，保留日期和图片", async t => {
  const nodes: MubuNode[] = [];
  stubFetch(t, (path, body) => {
    if (path === "/a.gif") return new Response(gif);
    if (path.endsWith("/edit/get")) return success({ baseVersion: 1, definition: { nodes } });
    assert.ok(path.endsWith("/events"));
    const [event] = JSON.parse(body).events;
    if (event.created) nodes.push(event.created[0].node);
    else Object.assign(nodes[0], event.updated[0].updated);
    return success();
  });
  const source = "{emoji:🌱} [ ] {due:2027-01-31} | 计划 |\n| --- |\n| 甲 | ![image](" + IMAGE_HOST + "a.gif)";
  await appendOutlineNodes("D", richOutline(markdownToOutline(source)), "U");
  assert.equal(nodes[0].taskStatus, 1);
  assert.equal(nodes[0].emoji, "🌱");
  const md = docToMarkdown("T", nodes, { includeIds: true }).slice(3).trim();
  assert.ok(md.startsWith(source));
  await updateNode("D", md, md.replace("甲", "乙"), undefined, "U");
  assert.deepEqual(readTable(nodes[0].text), [["计划"], ["乙"]]);
  assert.equal(nodes[0].images?.[0].uri, "a.gif");
  assert.ok(docToMarkdown("T", nodes).includes(source.replace("甲", "乙")));
});

test("本地含 # 的标题优先，不请求同名前缀的外部文档", async (t) => {
  const nodes = [{ id: "L", text: "C#基础" }, { id: "A", text: "正文" }];
  const reads: string[] = [];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      Object.assign(nodes[1], JSON.parse(body).events[0].updated[0].updated);
      return success();
    }
    reads.push(JSON.parse(body).docId);
    return success({ baseVersion: 1, definition: { nodes } });
  });
  await updateNode("D", "id:A", "见 [[C#基础]]", undefined, "U");
  assert.match(nodes[1].text, /data-node="L"/);
  assert.deepEqual(reads, ["D", "D"]);
});

test("关联按需建索引，同一次操作只索引一次，下一次重新读取", () => {
  let reads = 0;
  const nodes = [{ id: "B", get text() { reads++; return "目标"; } }];
  const external = new Map([["R", nodes]]);
  const resolve = mentionResolver("D", nodes, [], external);
  assert.equal(reads, 0);
  assert.equal(resolve("R#目标").nodeId, "B");
  const first = reads;
  assert.equal(resolve("R#目标").nodeId, "B");
  assert.equal(reads, first);
  nodes.push({ id: "C", text: "目标" });
  assert.throws(() => mentionResolver("D", [], [], external)("R#目标"), /同名/);
});

test("追加内容含无效关联时，不先读取图片或发送写入", async (t) => {
  const calls: string[] = [];
  stubFetch(t, path => {
    calls.push(path);
    return success({ baseVersion: 0 });
  });
  await assert.rejects(appendOutlineNodes("D", [
    { text: "见 [[缺失]]", rich: true, images: [IMAGE_HOST + "unused.png"] },
  ], "U"), /找不到关联目标/);
  assert.deepEqual(calls, ["/v3/api/document/edit/get"]);
});

test("大纲或子节点列表有空位时，预检和追加都必须在提交前失败", async t => {
  const calls: string[] = [];
  stubFetch(t, path => {
    calls.push(path);
    return success({ baseVersion: 0 });
  });
  for (const outline of [Array(1), [{ text: "父节点", children: Array(1) }]]) {
    await assert.rejects(validateNewOutline(outline), /大纲节点不能为空/);
    await assert.rejects(appendOutlineNodes("D", outline, "U"), /大纲节点不能为空/);
  }
  assert.ok(calls.every(path => path.endsWith("/edit/get")));
});

test("新节点的关联标题保留同批目标名称中的井号", async () => {
  const outline = ["引用 [[目标 C#基础]]", "目标 [[C#基础]]", "C#基础"].map(text => ({ text, rich: true }));
  await validateNewOutline(outline);
  await assert.rejects(validateNewOutline([{ text: "A#[[A#x]]", rich: true }]), /无法唯一确定含 # 的关联目标/);
});

test("新节点引用带井号的已有标题时，同批其他节点按完整标题定位", async (t) => {
  const nodes: MubuNode[] = [{ id: "A", text: "C#基础" }];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      nodes.push(...JSON.parse(body).events[0].created.map(({ node }: { node: MubuNode }) => node));
      return success();
    }
    assert.equal(JSON.parse(body).docId, "D");
    return success({ baseVersion: 1, definition: { nodes } });
  });
  await appendOutlineNodes("D", ["引用 [[目标 C#基础]]", "目标 [[C#基础]]"].map(text => ({ text, rich: true })), "U");
  assert.ok(nodes[1].text?.includes(`data-node="${nodes[2].id}"`));
  assert.match(nodes[2].text!, /data-node="A".*>C#基础<\/span>/);
});

test("一批附件中幕布图片不可用时，不提前上传已预检的本地图片", async (t) => {
  const uploads: string[] = [];
  stubFetch(t, path => {
    if (path.endsWith("/upload_img_base64")) uploads.push(path);
    if (path.endsWith("/missing.png")) return new Response(null, { status: 404 });
    return success({ baseVersion: 0, fileId: "upload" });
  });
  const file = { bytes: gif, size: { ow: 1, oh: 1 } };
  await assert.rejects(appendOutlineNodes("D", [
    { text: "附件", images: ["/local.gif", IMAGE_HOST + "missing.png"] },
  ], "U", new Map([["/local.gif", file]])), /HTTP 404/);
  assert.deepEqual(uploads, []);
});

test("多张本地图片并发上传，任一张失败时等全部返回再报错，不提交写入", async (t) => {
  let inFlight = 0;
  let peak = 0;
  const paths: string[] = [];
  const previousFetch = globalThis.fetch;
  process.env.MUBU_JWT_TOKEN = "test-token";
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (!path.endsWith("/upload_img_base64")) return success({ baseVersion: 0 });
    const nth = paths.filter((p) => p.endsWith("/upload_img_base64")).length;
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight--;
    return success(nth === 2 ? {} : { fileId: "f" + nth });
  };
  t.after(() => { globalThis.fetch = previousFetch; });
  const file = { bytes: gif, size: { ow: 1, oh: 1 } };
  const images = ["/a.gif", "/b.gif", "/c.gif"];
  await assert.rejects(appendOutlineNodes("D", [{ text: "图集", images }], "U", new Map(images.map((src) => [src, file]))),
    /幕布未返回图片地址，上传未确认/);
  assert.equal(peak, 3);
  assert.equal(inFlight, 0);
  assert.ok(!paths.some((p) => p.endsWith("/events")));
});

test("多个子节点重复使用同一本地图片只上传一次，回读保留所有引用", async (t) => {
  let uploads = 0;
  let nodes: MubuNode[] = [];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/upload_img_base64")) {
      assert.equal(JSON.parse(body).data, gif.toString("base64"));
      uploads++;
      return success({ fileId: "photo" });
    }
    if (path.endsWith("/events")) {
      nodes = [JSON.parse(body).events[0].created[0].node];
      return success();
    }
    return success({ baseVersion: nodes.length, definition: { nodes } });
  });
  const file = { bytes: gif, size: { ow: 1, oh: 1 } };
  await appendOutlineNodes("D", [{ text: "图集", children: ["甲", "乙"].map(text => ({ text, images: ["/local.gif"] })) }],
    "U", new Map([["/local.gif", file]]));
  assert.equal(uploads, 1);
  assert.deepEqual(nodes[0].children?.map(n => n.images?.[0].uri), ["photo", "photo"]);
});

test("单行正文与多行首行相同时必须消除歧义", () => {
  const nodes = [{ id: "A", text: "同名\n续行" }, { id: "B", text: "同名" }];
  for (const target of ["同名", "## 同名"]) assert.throws(() => findNode(nodes, target), /无法确定/);
  assert.equal(findNode(nodes, "## 同名 <!-- id:B -->").node.id, "B");
  assert.equal(findNode(nodes, "同名\n续行").node.id, "A");
});

test("追加响应超时后用同一批 ID 回读，无法确认时提供 ID 和原因", async (t) => {
  let nodes: MubuNode[] = [];
  let writes = 0;
  let visible = true;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      writes++;
      nodes = [JSON.parse(body).events[0].created[0].node];
      throw new DOMException("响应超时", "TimeoutError");
    }
    return success({ baseVersion: writes, definition: { nodes: visible ? nodes : [] } });
  });
  assert.deepEqual(await appendOutlineNodes("D", [{ text: "例会" }], "U"), { version: 1 });
  visible = false;
  await assert.rejects(appendOutlineNodes("D", [{ text: "周报" }], "U"), (error: Error) => {
    assert.ok(error.message.includes(nodes[0].id!));
    assert.match(error.message, /响应超时.*先检查/);
    return true;
  });
  assert.equal(writes, 2);
});

test("明确拒绝追加时保留原业务错误，不能当作响应超时", async (t) => {
  let reads = 0;
  stubFetch(t, path => {
    if (path.endsWith("/events")) return Response.json({ code: 5, msg: "版本冲突" });
    reads++;
    return success({ baseVersion: 0 });
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "周报" }], "U"), { code: 5, message: /版本冲突/ });
  assert.equal(reads, 1);
});

test("回读不能早于提交回执或修改前的文档，即使目标内容完全吻合", async t => {
  const original = { id: "A", text: "<span>原文</span>" };
  let latestVersion: number | undefined;
  let readVersion = 8;
  let saved: MubuNode[] | undefined;
  let writes = 0;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const [event] = JSON.parse(body).events;
      writes++;
      saved = event.created ? [original, event.created[0].node] : event.updated ? [event.updated[0].updated] : [];
      return success({ latestVersion });
    }
    const reply = success({ baseVersion: saved ? readVersion : 7, definition: { nodes: saved ?? [original] } });
    saved = undefined;
    return reply;
  });
  latestVersion = 9;
  const stale = /未确认.*回读版本 8.*提交版本 9/;
  await assert.rejects(appendOutlineNodes("D", [{ text: "新增" }], "M"), stale);
  await assert.rejects(updateNode("D", "id:A", "改后", undefined, "M"), stale);
  await assert.rejects(deleteNode("D", "id:A", "M"), stale);
  readVersion = 9;
  assert.deepEqual(await updateNode("D", "id:A", "改后", undefined, "M"), { version: 9 });
  latestVersion = undefined;
  readVersion = 6;
  await assert.rejects(updateNode("D", "id:A", "改后", undefined, "M"), /未确认.*回读版本 6.*原版本 7/);
  assert.equal(writes, 5);
});

test("另一端紧接着追加时，明确已找回本次新增内容，避免重复追加", async t => {
  let saved: MubuNode[] = [];
  let writes = 0;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      writes++;
      const [event] = JSON.parse(body).events;
      saved = [event.created[0].node, { id: "other", text: "别处追加" }];
      return success({ latestVersion: 8 });
    }
    return success({ baseVersion: saved.length ? 9 : 7, definition: { nodes: saved } });
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "本次新增" }], "M"), (error: Error) => {
    assert.ok(error.message.includes(saved[0].id!));
    assert.match(error.message, /本次新增节点.*已存在.*勿重复追加/);
    assert.doesNotMatch(error.message, /再重试/);
    return true;
  });
  assert.equal(writes, 1);
});

test("批量追加只找回被移动、改写的子节点时仍提示勿重复追加", async t => {
  let saved: MubuNode[] = [];
  let writes = 0;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      writes++;
      const child = JSON.parse(body).events[0].created[0].node.children[0];
      saved = [{ id: "other", text: "其他分组", children: [{ ...child, text: "被修改" }] }];
      return success({ latestVersion: 8 });
    }
    return success({ baseVersion: saved.length ? 9 : 7, definition: { nodes: saved } });
  });
  const batch = [{ text: "甲", children: [{ text: "子节点" }] }, { text: "乙" }];
  await assert.rejects(appendOutlineNodes("D", batch, "M"), error => {
    assert.ok(error instanceof UnconfirmedWrite);
    assert.match(error.message, /未确认.*1\/3.*已存在.*勿重复追加/);
    assert.doesNotMatch(error.message, /再重试/);
    return true;
  });
  assert.equal(writes, 1);
});

test("回读图片字段损坏时保留写入未确认状态和防重复提示", async t => {
  let nodes: unknown[] = [];
  stubFetch(t, (path, body) => {
    if (path === "/a.gif") return new Response(gif);
    if (path.endsWith("/events")) {
      nodes = [{ ...JSON.parse(body).events[0].created[0].node, images: [null] }];
      return success({ latestVersion: 8 });
    }
    return success({ baseVersion: nodes.length ? 8 : 7, definition: { nodes } });
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "附图", images: [IMAGE_HOST + "a.gif"] }], "M"), error => {
    assert.ok(error instanceof UnconfirmedWrite);
    assert.match(error.message, /未确认.*内容不一致.*已存在.*勿重复追加/);
    return true;
  });
});

test("加密文档明确拒绝协同写入时保留原因，不重发也不额外回读", async t => {
  const paths: string[] = [];
  stubFetch(t, path => {
    paths.push(path);
    if (path.endsWith("/events")) return Response.json({ code: 2003, msg: "Password Empty!" }, { status: 500 });
    return success({ baseVersion: 0 });
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "周报" }], "U"), { code: 2003, message: /文档已加密/ });
  assert.deepEqual(paths, ["/v3/api/document/edit/get", "/v3/api/colla/events"]);
});

test("响应中断后只提交一次并回读，只有追加的随机 ID 能区分本次提交与他人同样的操作", async t => {
  let version = 0;
  const nodes: MubuNode[] = [];
  const calls: string[] = [];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/edit/get")) {
      calls.push("get");
      return success({ baseVersion: version, definition: { nodes } });
    }
    const [event] = JSON.parse(body).events;
    calls.push(event.name);
    version++;
    if (event.created) nodes.push(event.created[0].node);
    else if (event.updated) Object.assign(nodes[0], event.updated[0].updated);
    else nodes.pop();
    if (event.updated) throw new Error("响应中断");
    return Response.json({ code: -1, msg: event.created ? "auth service timed out" : "服务器异常" }, { status: 500 });
  });
  assert.deepEqual(await appendOutlineNodes("D", [{ text: "初稿" }], "U"), { version: 1 });
  await assert.rejects(updateNode("D", "初稿", "定稿", undefined, "U"), /响应中断.*版本 2.*目标状态.*无法确认本次提交.*勿重试/);
  assert.equal(nodes[0].text, "<span>定稿</span>");
  await assert.rejects(deleteNode("D", "定稿", "U"), /服务器异常.*版本 3.*目标状态.*无法确认本次提交.*勿重试/);
  assert.equal(nodes.length, 0);
  assert.deepEqual(calls, ["get", "create", "get", "get", "update", "get", "get", "delete", "get"]);
});

test("修改和删除的提交响应中断时明确提示结果未知，不自动重发", async t => {
  let writes = 0;
  stubFetch(t, path => {
    if (path.endsWith("/events")) {
      writes++;
      throw new Error("响应中断");
    }
    return success({ baseVersion: 1, definition: { nodes: [{ id: "ABC", text: "正文" }] } });
  });
  const message = /结果未知.*响应中断.*ABC/;
  await assert.rejects(updateNode("D", "id:ABC", "修改", undefined, "U"), message);
  await assert.rejects(deleteNode("D", "id:ABC", "U"), message);
  assert.equal(writes, 2);
});

test("提交中断后读到与修改前相同的内容不能证明这次修改成功", async t => {
  let version = 7;
  stubFetch(t, path => {
    if (path.endsWith("/events")) throw new Error("连接中断");
    return success({ baseVersion: version++, definition: { nodes: [{ id: "A", text: "<span>原文</span>" }] } });
  });
  await assert.rejects(updateNode("D", "id:A", "原文", undefined, "U"), /结果未知.*连接中断.*未确认.*相同内容/);
});

test("提交中断且回读版本缺失、停滞或跳跃时，即使内容吻合也不能确认本次操作", async t => {
  const node = { id: "A", text: "待修改" };
  let version: number | undefined;
  let saved: MubuNode[] | undefined;
  let writes = 0;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const [event] = JSON.parse(body).events;
      saved = event.created ? [node, event.created[0].node] : event.updated ? [event.updated[0].updated] : [];
      writes++;
      throw new Error("响应中断");
    }
    const reply = success({ baseVersion: saved ? version : 7, definition: { nodes: saved ?? [node] } });
    saved = undefined;
    return reply;
  });
  for (version of [undefined, 7, 9]) {
    const reason = /结果未知.*响应中断.*未确认.*版本/;
    await assert.rejects(appendOutlineNodes("D", [{ text: "新增" }], "M"), reason);
    await assert.rejects(updateNode("D", "id:A", "已修改", undefined, "M"), reason);
    await assert.rejects(deleteNode("D", "id:A", "M"), reason);
  }
  assert.equal(writes, 9);
});

test("节点修改或删除提交后回读中断时要提示先核对原节点 ID", async t => {
  let submitted = false;
  stubFetch(t, path => {
    if (path.endsWith("/events")) {
      submitted = true;
      return success();
    }
    if (submitted) {
      submitted = false;
      throw new Error("连接中断");
    }
    return success({ baseVersion: 1, definition: { nodes: [{ id: "ABC", text: "正文" }] } });
  });
  const message = /已提交.*ABC.*连接中断/;
  await assert.rejects(updateNode("D", "id:ABC", "修改", undefined, "U"), message);
  await assert.rejects(deleteNode("D", "id:ABC", "U"), message);
});

test("不可读取的原生表格不能被提示文字覆盖", async t => {
  const nodes = [{ id: "B", text: '<div class="table-container"></div>' }];
  stubFetch(t, path => {
    assert.ok(path.endsWith("/edit/get"));
    return success({ baseVersion: 1, definition: { nodes } });
  });
  await assert.rejects(updateNode("D", "id:B", "替换内容", undefined, "U"), /表格/);
});

test("无法读取的表格与其他节点正文发生 ID 冲突时，明确指向网页，不能拿警告当作正文", async t => {
  const nodes = [{ id: "A", text: "id:T" }, { id: "T", text: '<div class="table-container"></div>' }];
  const warning = docToMarkdown("测试", nodes, { includeIds: true }).trim().split("\n").at(-1)!;
  let writes = 0;
  stubFetch(t, path => {
    if (path.endsWith("/events")) writes++;
    return success({ baseVersion: 1, definition: { nodes } });
  });
  for (const target of ["id:T", warning]) {
    await assert.rejects(deleteNode("D", target, "U"), /表格.*幕布网页/);
    await assert.rejects(updateNode("D", target, "改", undefined, "U"), /表格.*幕布网页/);
  }
  assert.equal(writes, 0);
});

test("修改后节点被移动不能确认成功", async t => {
  let nodes: MubuNode[] = [{ id: "A", text: "原文" }, { id: "B", text: "其他" }];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      nodes = [{ ...nodes[1], children: [JSON.parse(body).events[0].updated[0].updated] }];
      return success();
    }
    return success({ baseVersion: 1, definition: { nodes } });
  });
  await assert.rejects(updateNode("D", "id:A", "新内容", undefined, "U"), /未确认/);
});

test("回读检测追加错位、修改丢失未指定内容、删除波及其他节点", async (t) => {
  const original = { id: "A", text: "原文", note: "备注", children: [{ id: "C", text: "子" }],
    images: [{ id: "I", uri: "img", ow: 1, oh: 1 }] };
  const sibling = { id: "B", text: "保留" };
  let saved: MubuNode[] | undefined;
  let missing = "";
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const event = JSON.parse(body).events[0];
      if (event.created) saved = [event.created[0].node, original, sibling];
      else if (event.updated) saved = [{ ...original, ...event.updated[0].updated, [missing]: undefined }, sibling];
      else saved = [];
      return success();
    }
    const data = success({ baseVersion: saved ? 2 : 1, definition: { nodes: saved ?? [original, sibling] } });
    saved = undefined;
    return data;
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "末尾" }], "U"), /未确认/);
  for (missing of ["children", "note", "images"]) {
    await assert.rejects(updateNode("D", "id:A", "新内容", undefined, "U"), /未确认/);
  }
  await assert.rejects(deleteNode("D", "id:A", "U"), /未确认/);
});

test("回读中原有节点 ID 仍在但正文丢失或子节点移位，不能确认写入成功", async t => {
  const sibling = { id: "B", text: "原文", children: [{ id: "C", text: "子" }] };
  const target = { id: "A", text: "目标" };
  let saved: MubuNode[] | undefined;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const [event] = JSON.parse(body).events;
      const lost = { ...sibling, text: "" };
      if (event.created) saved = [target, lost, event.created[0].node];
      else if (event.updated) saved = [event.updated[0].updated, lost];
      else saved = [{ ...sibling, children: [] }, ...sibling.children];
      return success();
    }
    const response = success({ baseVersion: saved ? 2 : 1, definition: { nodes: saved ?? [target, sibling] } });
    saved = undefined;
    return response;
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "新节点" }], "U"), /未确认/);
  await assert.rejects(updateNode("D", "目标", "改", undefined, "U"), /未确认/);
  await assert.rejects(deleteNode("D", "目标", "U"), /未确认/);
});

test("别处正文变化只在提交明确成功且有额外版本时提示，目标、子树和内容缺失仍须拒绝", async t => {
  const child = { id: "C", text: "子" };
  const original = { id: "A", text: "原文", children: [child] };
  const other = { id: "B", text: "同事原文", note: "保留" };
  let saved: MubuNode[] | undefined;
  let version: number | undefined;
  let damage: (nodes: MubuNode[]) => void;
  let interrupted = false;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const update = JSON.parse(body).events[0].updated[0].updated;
      saved = [{ ...original, ...update }, { ...other, text: "同事新文" }];
      damage(saved);
      if (interrupted) throw new Error("提交中断");
      return success();
    }
    const reply = success({ baseVersion: saved ? version : 1, definition: { nodes: saved ?? [original, other] } });
    saved = undefined;
    return reply;
  });
  const write = () => updateNode("D", "id:A", "新文", undefined, "M");
  damage = () => {};
  for (version of [undefined, 1, 2]) await assert.rejects(write(), /未确认/);
  version = 3;
  interrupted = true;
  await assert.rejects(write(), /结果未知.*提交中断.*未确认/);
  interrupted = false;
  for (damage of [
    nodes => { nodes[0].text = "不是要求的新文"; },
    nodes => { nodes[0].children = [{ ...child, text: "子节点被覆盖" }]; },
    nodes => { nodes[1].text = "<span>&nbsp;</span>"; },
    nodes => { nodes[1].note = ""; },
    nodes => { nodes.pop(); },
    nodes => { nodes.reverse(); },
  ] as ((nodes: MubuNode[]) => void)[]) await assert.rejects(write(), /未确认/);
});

test("独立关联须指向其他节点，跨文档预取与行内语法一致", async (t) => {
  await assert.rejects(validateNewOutline([{ text: "[[缺失]]", rich: true }]), /找不到关联目标/);
  let saved: MubuNode[] = [];
  const reads: string[] = [];
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      saved = JSON.parse(body).events[0].created.map(({ node }: { node: MubuNode }) => node);
      return success();
    }
    const { docId } = JSON.parse(body);
    reads.push(docId);
    return success({ baseVersion: 1, definition: { nodes: docId === "D" ? saved : [{ id: "X", text: "远程" }] } });
  });
  await appendOutlineNodes("D", ["目标", "[[目标]]", "见 [[E\\#远程]]", "`[[F#代码]]`"].map(text => ({ text, rich: true })), "U");
  assert.deepEqual(reads, ["D", "E", "D"]);
  assert.ok(saved[1].text?.includes(`data-node="${saved[0].id}"`));
  assert.match(saved[2].text!, /data-node="X"/);
});

test("照抄转义过的正文应找到原节点，纯文本中的待办标记不改变目标", () => {
  const nodes = [
    { id: "A", text: "<span>说明 &lt;!-- id:B --&gt;</span>" },
    { id: "B", text: "<span>项目</span>" },
    { id: "C", text: "<span>[x] 项目</span>" },
  ];
  const copied = docToMarkdown("文档", nodes).split("\n")[2];
  assert.equal(findNode(nodes, copied).node.id, "A");
  assert.throws(() => findNode(nodes, "## 项目 <!-- id:C -->"), /正文.*不一致/);
  assert.equal(findNode(nodes, "[x] 项目").node.id, "C");
  assert.throws(() => findNode([{ ...nodes[1], taskStatus: 2 }, nodes[2]], "[x] 项目"), /2 个同名节点/);
  assert.throws(() => findNode(nodes, "说明 <!-- id:B -->"), /无法确定/);
  assert.throws(() => findNode([nodes[0], { id: "B", text: "说明" }], "说明 <!-- id:B -->"), /无法确定/);
});

test("节点正文恰好是另一节点的 ID 写法时，拒绝歧义，带注释的完整正文仍能分别定位", async t => {
  const nodes = [{ id: "A", text: "<span>id:B</span>" }, { id: "B", text: "保留" }];
  let writes = 0;
  stubFetch(t, path => {
    if (path.endsWith("/events")) writes++;
    return success({ baseVersion: 1, definition: { nodes } });
  });
  await assert.rejects(deleteNode("D", "id:B", "U"), /无法确定.*include_ids/);
  await assert.rejects(updateNode("D", "id:B", "改", undefined, "U"), /无法确定.*include_ids/);
  assert.equal(writes, 0);
  const lines = docToMarkdown("测试", nodes, { includeIds: true }).split("\n");
  assert.equal(findNode(nodes, lines[2]).node.id, "A");
  assert.equal(findNode(nodes, lines[3]).node.id, "B");
  nodes[0].text = "<span>id:B\n第二行</span>";
  assert.throws(() => findNode(nodes, "id:B"), /无法确定.*include_ids/);
  assert.equal(findNode(nodes, lines[3]).node.id, "B");
});

test("裸 ID 与正文冲突时指引复制全部行，不能在裸 ID 和末行之间循环", () => {
  for (const body of ["第一行\n第二行", renderTable([["标题"], ["内容"]])]) {
    const nodes = [{ id: "A", text: "id:B" }, { id: "B", text: body }];
    const md = docToMarkdown("测试", nodes, { includeIds: true });
    const target = md.slice(md.indexOf("<!-- id:A -->") + "<!-- id:A -->".length).trim();
    for (const partial of ["id:B", target.split("\n").at(-1)!]) {
      assert.throws(() => findNode(nodes, partial), /include_ids.*完整正文.*全部行/);
    }
    assert.equal(findNode(nodes, target).node.id, "B");
    assert.throws(() => findNode(nodes, target.replace(/第一行|标题/, "旧值")), /正文.*不一致/);
  }
});

test("带列表和引用续行的节点能按读取结果定位，正文过期时拒绝修改", () => {
  const nodes = [{ id: "A", text: "第一行\n- 正文\n&gt; 引用\n2. 序号" }];
  for (const includeIds of [true, false]) {
    const copied = docToMarkdown("文档", nodes, { includeIds }).split("\n").slice(2).join("\n");
    assert.equal(findNode(nodes, copied).node.id, "A");
    assert.throws(() => findNode(nodes, copied.replace("正文", "旧内容")), /不一致|找不到/);
  }
});

test("用图片网址区分纯图片节点，重复节点 ID 不能用于修改和删除", () => {
  const nodes = [
    { id: "A", images: [{ id: "i1", uri: "a.png", ow: 1, oh: 1 }] },
    { id: "B", images: [{ id: "i2", uri: "b.png", ow: 1, oh: 1 }] },
  ];
  assert.equal(findNode(nodes, `![image](${IMAGE_HOST}b.png)`).node.id, "B");
  assert.throws(() => findNode(nodes.slice(0, 1), `![image](${IMAGE_HOST}b.png)`), /找不到/);
  assert.throws(() => findNode([nodes[0], { ...nodes[1], id: "A" }], "id:A"), /ID.*重复/);
});

test("删除回读不能把异常大纲解释为删除成功", async (t) => {
  const node = { id: "A", text: "<span>项目</span>" };
  let reads = 0;
  stubFetch(t, (path) => {
    if (path.endsWith("/events")) return success();
    return success(reads++ % 2 === 0 ? { baseVersion: 7, definition: { nodes: [node] } } : saved);
  });
  let saved: object;
  for (saved of [{ baseVersion: 7, definition: "[]" }, { baseVersion: 0, definition: { other: 42 } },
    { baseVersion: 8, definition: { nodes: [{}] } }]) {
    await assert.rejects(deleteNode("D", "id:A", "U"), /格式不认识|回读的节点.*没有 ID/);
  }
  saved = { baseVersion: 8, definition: "{}" };
  assert.deepEqual(await deleteNode("D", "id:A", "U"), { version: 8, removed: 1 });
});

test("删除回读核对全部后代和版本，版本缺失时仍允许确认", async (t) => {
  const child = { id: "B", text: "<span>子节点</span>" };
  const parent = { id: "A", text: "<span>父节点</span>", children: [child] };
  let readingAfterWrite = false;
  let writes = 0;
  let priorNodes: MubuNode[] = [parent];
  let saved: object;
  stubFetch(t, (path) => {
    if (path.endsWith("/events")) {
      readingAfterWrite = true;
      writes++;
      return success();
    }
    if (readingAfterWrite) {
      readingAfterWrite = false;
      return success(saved);
    }
    return success({ baseVersion: 7, definition: { nodes: priorNodes } });
  });
  saved = { baseVersion: 8, definition: { nodes: [child] } };
  await assert.rejects(deleteNode("D", "id:A", "U"), /未确认节点已删除.*B/);
  saved = { baseVersion: 7, definition: {} };
  await assert.rejects(deleteNode("D", "id:A", "U"), /版本.*未更新/);
  saved = { definition: {} };
  assert.deepEqual(await deleteNode("D", "id:A", "U"), { removed: 2, version: undefined });

  priorNodes = [parent, { id: "C", text: "<span>重复子节点</span>", children: [child] }];
  await assert.rejects(deleteNode("D", "id:A", "U"), /ID.*B.*重复/);
  priorNodes = [parent, { text: "<span>无 ID</span>" }];
  // 提示指出缺 ID 的是哪个节点，不能误报目标节点
  await assert.rejects(deleteNode("D", "id:A", "U"), (error: Error) => /「无 ID」没有 ID/.test(error.message) && !/目标节点/.test(error.message));
  priorNodes = [{ ...parent, children: [{ text: "<span>无 ID 子节点</span>" }] }];
  await assert.rejects(deleteNode("D", "id:A", "U"), /要删除的子节点「无 ID 子节点」没有 ID/);
  assert.equal(writes, 3, "节点 ID 缺失或重复时不能提交删除");
});

test("追加已提交但回读失败时报告新节点 ID 和失败原因", async (t) => {
  let nodeId: string | undefined;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      nodeId = JSON.parse(body).events[0].created[0].node.id;
      return success();
    }
    if (nodeId) throw new Error("读取超时");
    return success({ baseVersion: 0 });
  });
  await assert.rejects(appendOutlineNodes("D", [{ text: "周报" }], "U"), (error: Error) => {
    assert.ok(nodeId && error.message.includes(nodeId));
    assert.match(error.message, /已提交.*先检查.*再重试/s);
    assert.match(error.message, /读取超时/);
    return true;
  });
});

test("回读日期时间被保存为全天时，修改结果不能报成功", async (t) => {
  let node: MubuNode = { id: "A", text: "<span>项目</span>" };
  stubFetch(t, (path, body) => {
    if (path.endsWith("/events")) {
      const updated = JSON.parse(body).events[0].updated[0].updated;
      assert.equal(updated.deadlineType, "datetime");
      node = { ...updated, deadlineType: "date" };
      return success();
    }
    return success({ baseVersion: 7, definition: { nodes: [node] } });
  });
  await assert.rejects(updateNode("D", "id:A", "{due:2027-01-31 00:00} 待办", undefined, "U"), /未确认节点修改/);
});

test("创建前检查子节点和描述中的关联，跨文档关联也先读目标文档核对", async (t) => {
  stubFetch(t, (_, body) => success({ baseVersion: 1, definition: { nodes: JSON.parse(body).docId === "external" ? [{ id: "R", text: "<span>远程节点</span>" }] : [] } }));
  const nodes = [
    { text: "目标", rich: true },
    { text: "章节", rich: true, children: [{ text: "见 [[目标]]", note: "参考 [[外部]]", rich: true }] },
  ];
  await assert.rejects(async () => validateNewOutline(nodes), /找不到关联目标「外部」/);
  nodes[1].children![0].note = "参考 [[external#远程节点]]";
  await assert.doesNotReject(async () => validateNewOutline(nodes));
  nodes[1].children![0].note = "参考 [[external#没有的节点]]";
  await assert.rejects(async () => validateNewOutline(nodes), /找不到关联目标「没有的节点」/);
});

test("创建前拒绝不可读或格式错误的本地附件", async () => {
  const invalidImage = fileURLToPath(new URL("../package.json", import.meta.url));
  await assert.rejects(async () => validateNewOutline([{ text: "图", images: [invalidImage] }]), /只支持 PNG、JPEG、GIF/);
  await assert.rejects(async () => validateNewOutline([{ text: "图", images: [invalidImage + "/missing.png"] }]), /读取本地图片失败/);
});

test("修改表格时照抄读出的顶层表格分隔标记仍按表格写入，改成非表格内容则拒绝", async (t) => {
  const nodes: MubuNode[] = [{ id: "A", text: "<span>前文</span>", heading: 2 }, { id: "T", text: renderTable([["甲", "乙"], ["1", "2"]]) }];
  let submits = 0;
  stubFetch(t, (path, body) => {
    if (path.endsWith("/edit/get")) return success({ baseVersion: 1, definition: { nodes } });
    submits++;
    Object.assign(nodes[1], JSON.parse(body).events[0].updated[0].updated);
    return success();
  });
  const read = docToMarkdown("D", nodes);
  const table = read.slice(read.indexOf("<!-- mubu:root-table -->"));
  assert.ok(table.startsWith("<!-- mubu:root-table -->\n\n| 甲 | 乙 |"), read);
  await updateNode("D", "id:T", table.replace("| 1 |", "| 3 |"), undefined, "U");
  assert.deepEqual(readTable(nodes[1].text), [["甲", "乙"], ["3", "2"]]);
  await assert.rejects(updateNode("D", "id:T", "普通文字", undefined, "U"), /表格/);
  assert.equal(submits, 1, "改成非表格内容不应提交");
});

test("本地图片读取失败时，等已发出的幕布图片请求结束再报错", async (t) => {
  let inFlight = 0;
  process.env.MUBU_JWT_TOKEN = "test-token";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith(IMAGE_HOST)) {
      inFlight++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      inFlight--;
      return new Response(gif);
    }
    return success({ baseVersion: 1, definition: { nodes: [{ id: "N", text: "<span>图</span>" }] } });
  });
  await assert.rejects(updateNode("D", "图", `图 ![a](${IMAGE_HOST}a.gif) ![b](/nonexistent/b.png)`, undefined, "U"), /读取本地图片失败/);
  assert.equal(inFlight, 0, "报错时不能留下在途的图片请求");
});
