import assert from "node:assert/strict";
import { test } from "node:test";
import { apiPost, appendOutlineNodes, ensureDeletable, updateNode } from "../src/mubu-client.ts";
import { IMAGE_HOST } from "../src/markdown.ts";

process.env.MUBU_JWT_TOKEN = "offline";

test("读请求同时发出，写请求等前面的响应体读完才发，没有固定间隔", async t => {
  const starts: string[] = [];
  const prior: number[] = [];
  let finished = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    starts.push(new URL(url).pathname);
    prior.push(finished);
    return new Response(new ReadableStream({
      async start(controller) {
        await new Promise(resolve => setTimeout(resolve, 50));
        controller.enqueue(new TextEncoder().encode('{"code":0,"data":{"name":"测试"}}'));
        controller.close();
        finished++;
      },
    }));
  });
  const begin = performance.now();
  await Promise.all([ensureDeletable(["A", "B"], []), apiPost("/other")]);
  assert.deepEqual(starts, ["/v3/api/document/edit/get", "/v3/api/document/edit/get", "/other"]);
  assert.deepEqual(prior, [0, 0, 2]);
  assert.ok(performance.now() - begin < 300, "不再有 300ms 固定间隔");
});

test("同时进行的读请求不超过 6 个，其余排队", async t => {
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, "fetch", async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    return Response.json({ code: 0, data: {} });
  });
  await Promise.all(Array.from({ length: 10 }, () => apiPost("/v3/api/list/get")));
  assert.equal(peak, 6);
});

test("写请求等之前的读请求完成，之后的读请求等写请求完成", async t => {
  const log: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname.split("/").at(-1);
    log.push("开始 " + path);
    await new Promise(resolve => setTimeout(resolve, 20));
    log.push("结束 " + path);
    return Response.json({ code: 0, data: {} });
  });
  await Promise.all([apiPost("/v3/api/list/get"), apiPost("/v3/api/colla/events"), apiPost("/v3/api/list/search")]);
  assert.deepEqual(log, ["开始 get", "结束 get", "开始 events", "结束 events", "开始 search", "结束 search"]);
});

test("附件图片并发读取；遇到 429 后不再发出排队的附件和写入，遵守 Retry-After", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith(".png")) {
      await new Promise(resolve => setTimeout(resolve, 20));
      return new Response("slow", { status: 429, headers: { "Retry-After": "120" } });
    }
    return Response.json({ code: 0, data: { baseVersion: 0 } });
  });
  const images = Array.from({ length: 8 }, (_, index) => IMAGE_HOST + index + ".png");
  await assert.rejects(appendOutlineNodes("D", [{ text: "图", images }], "M"), /429/);
  now += 119_000;
  await assert.rejects(apiPost("/blocked"), /429/);
  // 已发出的 6 张照常返回，排队的 2 张和写入都没有发出。
  assert.deepEqual(calls, ["/v3/api/document/edit/get", ...images.slice(0, 6).map(src => new URL(src).pathname)]);
  now += 1000;
  await apiPost("/manual");
  assert.equal(calls.at(-1), "/manual");
});

test("并发读返回不同的暂停时间，后到的短暂停不能提前放行排队的写入", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    paths.push(new URL(url).pathname);
    if (paths.length > 2) return Response.json({ code: 0 });
    return new Response("限流", { status: 429, headers: { "Retry-After": paths.length === 1 ? "120" : "0" } });
  });
  const results = await Promise.allSettled([apiPost("/v3/api/list/get"), apiPost("/v3/api/list/search"), apiPost("/write")]);
  assert.ok(results.every(result => result.status === "rejected"));
  now += 119_999;
  await assert.rejects(apiPost("/early"), /429.*本次未发送/);
  now++;
  await apiPost("/manual");
  assert.deepEqual(paths, ["/v3/api/list/get", "/v3/api/list/search", "/manual"]);
});

test("HTTP 日期形式的限流和无等待时间的拒绝均阻止排队中的请求", async t => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return response.clone();
  });
  for (const [status, seconds] of [[429, 90], [429, 60], [503, 90], [401, 60], [403, 60], [200, 60]]) {
    const before = calls;
    response = status === 200 ? Response.json({ code: 2, msg: "token expired" })
      : new Response("拒绝", { status, headers: seconds === 90 ? { "Retry-After": new Date(now + 90000).toUTCString() } : {} });
    const results = await Promise.allSettled([apiPost("/first"), apiPost("/queued")]);
    assert.ok(results.every(r => r.status === "rejected"));
    now += seconds * 1000 - 1;
    await assert.rejects(apiPost("/early"), /暂停/);
    assert.equal(calls - before, 1);
    now++;
  }
});

test("幕布图片返回 401、403 只让本次写入失败，不暂停后续请求", async t => {
  // 前面的用例用模拟时钟留下了暂停期，这里固定在其后的时刻；本用例内若再暂停仍会挡住 /next。
  const now = Date.now() + 3_600_000;
  for (const status of [401, 403]) {
    t.mock.method(Date, "now", () => now);
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/x.png") return new Response("denied", { status });
      return Response.json({ code: 0, data: { baseVersion: 0 } });
    });
    await assert.rejects(appendOutlineNodes("D", [{ text: "图", images: [IMAGE_HOST + "x.png"] }], "M"),
      new RegExp(`读取幕布图片失败（HTTP ${status}）`));
    await apiPost("/next");
    assert.equal(calls.at(-1), "/next");
    t.mock.restoreAll();
  }
});

test("读请求遇到 429 后，排队中尚未发出的请求被拒绝且不发送", async t => {
  // 暂停状态是进程级的，本用例放最后，时钟固定在前面用例留下的暂停期之后。
  const now = Date.now() + 7_200_000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return new Response("slow", { status: 429, headers: { "Retry-After": "30" } });
  });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => apiPost("/v3/api/list/get")));
  assert.ok(results.every(r => r.status === "rejected"));
  assert.equal(calls, 6);
  assert.ok(results.slice(6).every(r => r.status === "rejected" && /本次未发送/.test(String(r.reason))));
});

test("明确限流的响应体即使中断也不回读，不丢失 HTTP 状态和中断原因", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2099, 0, 1));
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith("/edit/get")) return Response.json({ code: 0, data: { baseVersion: 1, definition: { nodes: [{ id: "A", text: "旧" }] } } });
    return new Response(new ReadableStream({ start(controller) { controller.error(new Error("响应体中断")); } }),
      { status: 429, headers: { "Retry-After": "120" } });
  });
  await assert.rejects(updateNode("D", "id:A", "新", undefined, "U"), /429.*响应体中断/);
  await assert.rejects(apiPost("/next"), /429.*本次未发送/);
  assert.deepEqual(paths, ["/v3/api/document/edit/get", "/v3/api/colla/events"]);
});

test("写入返回 503 带 Retry-After 时仍回读一次确认，其余请求照常暂停", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2100, 0, 1));
  const nodes: { id: string; text: string }[] = [];
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith("/edit/get")) return Response.json({ code: 0, data: { baseVersion: nodes.length, definition: { nodes } } });
    nodes.push(...JSON.parse(String(init.body)).events[0].created.map((entry: { node: { id: string; text: string } }) => entry.node));
    return new Response("busy", { status: 503, headers: { "Retry-After": "30" } });
  });
  assert.deepEqual(await appendOutlineNodes("D", [{ text: "已落盘" }], "M"), { version: 1 });
  assert.deepEqual(paths.map(path => path.split("/").pop()), ["get", "events", "get"]);
  await assert.rejects(apiPost("/v3/api/list/get"), /暂停/);
});

test("Retry-After: 0 不暂停后续请求；鉴权失败的报错保留幕布原始信息", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2200, 0, 1));
  let response = new Response("限流", { status: 429, headers: { "Retry-After": "0" } });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return response.clone(); });
  await assert.rejects(apiPost("/first"), /限流/);
  response = Response.json({ code: 0, data: {} });
  await apiPost("/next");
  assert.equal(calls, 2, "Retry-After 为 0 时下一次请求照常发出");
  response = Response.json({ code: 2, msg: "token expired" });
  await assert.rejects(apiPost("/auth"), /鉴权失败.*token expired/);
});

test("错误信息里只是碰巧含 auth、token 等字样时不当成鉴权失败，不暂停请求", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2300, 0, 1));
  let calls = 0;
  let body: object = {};
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(body); });
  for (const msg of ["12345:docauth3", "author not allowed", "tokenize failed"]) {
    body = { code: 5, msg };
    await assert.rejects(apiPost("/x"), (error: Error) => /API 错误 code=5/.test(error.message) && !/鉴权/.test(error.message));
  }
  body = { code: 0, data: {} };
  await apiPost("/after");
  assert.equal(calls, 4, "没有触发暂停");
});

test("幕布登录失效（code=2）无论信息怎么写都按鉴权失败处理", async t => {
  t.mock.method(Date, "now", () => Date.UTC(2400, 0, 1));
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 2, data: { message: "会话失效" }, msg: "会话失效" }));
  await assert.rejects(apiPost("/x"), /鉴权失败 \(code=2: 会话失效\)/);
});

test("下划线、驼峰写法里的 token、auth 等仍按鉴权失败处理", async t => {
  let now = Date.UTC(2500, 0, 1);
  t.mock.method(Date, "now", () => now);
  for (const msg of ["token_expired", "invalid_token", "TokenExpiredError", "Auth failed", "LOGIN required"]) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ code: 9, msg }));
    await assert.rejects(apiPost("/x"), /鉴权失败/, msg);
    now += 3_600_000;
  }
});
