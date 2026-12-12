import { test } from "node:test";
import assert from "node:assert/strict";
import { apiPost, ensureDeletable, ensureFolder, listFolder, readDocument } from "../src/mubu-client.ts";

// 用替身 fetch 返回幕布的响应体，不访问网络
function stubFetch(body: object, status = 200) {
  const original = globalThis.fetch;
  process.env.MUBU_JWT_TOKEN ||= "test-token";
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("读取已删除或不存在的文档（幕布实测返回 code 16）时说明原因，不只给错误码", async () => {
  const restore = stubFetch({ code: 16, msg: "12345:docauth3" });
  try {
    await assert.rejects(readDocument("docauth3"), (error: Error) => {
      assert.match(error.message, /找不到文档 docauth3/);
      assert.match(error.message, /已删除/);
      assert.match(error.message, /code=16/);
      return true;
    });
  } finally {
    restore();
  }
});

// 按请求路径和参数给出响应，模拟幕布：已删除的文件夹 dir 里 deleted 为 2（实测），文档读取返回 code 16
function stubRoutes(route: (path: string, body: Record<string, string>) => object) {
  const original = globalThis.fetch;
  process.env.MUBU_JWT_TOKEN ||= "test-token";
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    return new Response(JSON.stringify(route(path, JSON.parse(String(init.body)))));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
const folderListing = (id: string, deleted: number) => ({ code: 0, data: { folders: [], documents: [], dir: [{ id, deleted, name: "f" }] } });

test("文件夹已删除、不存在或返回格式不认识时明确报错；根目录不检查", async () => {
  const { calls, restore } = stubRoutes((_, body) => {
    if (body.folderId === "gone") return folderListing("gone", 2);
    if (body.folderId === "missing") return { code: 0, data: { folders: [], documents: [], dir: [] } };
    if (body.folderId === "odd") return { code: 0, data: { folders: [], documents: [] } };
    return folderListing(body.folderId, 0);
  });
  try {
    await assert.rejects(listFolder("gone"), /找不到文件夹 gone：可能已删除/);
    await assert.rejects(ensureFolder("missing"), /找不到文件夹 missing/);
    await assert.rejects(listFolder("odd"), /格式不认识/);
    assert.deepEqual((await listFolder("ok")).folders, []);
    const before = calls.length;
    await ensureFolder("0");
    assert.equal(calls.length, before, "根目录不发请求");
  } finally {
    restore();
  }
});

test("批量删除前检查：有一项不存在就整批不删，并列出问题 ID", async () => {
  const { restore } = stubRoutes((path, body) => {
    if (path.endsWith("/document/edit/get")) return body.docId === "goneDoc" ? { code: 16, msg: "1:goneDoc" } : { code: 0, data: { name: "d" } };
    return folderListing(body.folderId, body.folderId === "goneDir" ? 2 : 0);
  });
  try {
    await assert.rejects(ensureDeletable(["okDoc", "goneDoc"], ["okDir", "goneDir"]), (error: Error) => {
      assert.match(error.message, /未删除任何一项/);
      assert.match(error.message, /goneDoc/);
      assert.match(error.message, /goneDir/);
      assert.doesNotMatch(error.message, /okDoc|okDir/);
      return true;
    });
    await ensureDeletable(["okDoc"], ["okDir"]);
  } finally {
    restore();
  }
});

test("其他接口错误仍带上幕布的错误码和原始信息", async () => {
  const restore = stubFetch({ code: 5, msg: "参数错误" });
  try {
    await assert.rejects(apiPost("/v3/api/list/get"), /API 错误 code=5: 参数错误/);
  } finally {
    restore();
  }
});

test("加密文档（实测 code=2003 Password Empty!）提示文档已加密", async () => {
  const restore = stubFetch({ code: 2003, msg: "Password Empty!" });
  try {
    await assert.rejects(apiPost("/v3/api/document/edit/get"), /文档已加密.*code=2003/);
  } finally {
    restore();
  }
});

test("网关返回 5xx 时仍保留幕布的明确加密错误和状态码", async t => {
  process.env.MUBU_JWT_TOKEN = "offline";
  for (const status of [500, 503]) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ code: 2003, msg: "Password Empty!" }, {
      status, headers: { "Retry-After": "0" },
    }));
    await assert.rejects(readDocument("D"), { code: 2003, message: new RegExp(`HTTP ${status}.*文档已加密`) });
  }
});

test("批量删除预检超时逐项标注对象 ID", async () => {
  const { restore } = stubRoutes(() => { throw new Error("请求超时"); });
  try {
    await assert.rejects(ensureDeletable(["a"], ["b"]), (error: Error) => {
      assert.match(error.message, /未删除任何一项/);
      assert.match(error.message, /文档 a：请求超时/);
      assert.match(error.message, /文件夹 b：请求超时/);
      return true;
    });
  } finally {
    restore();
  }
});

test("HTTP 错误不能凭业务码 0 当成成功", async () => {
  const restore = stubFetch({ code: 0, data: { id: "f" } }, 503);
  try {
    await assert.rejects(apiPost("/v3/api/list/create_folder"), /HTTP 503/);
  } finally {
    restore();
  }
});

test("批量删除前拒绝无效文档数据、根目录和空文件夹 ID", async () => {
  const { calls, restore } = stubRoutes((_, body) => ({ code: 0, data: body.docId === "missing" ? null : { definition: "[]" } }));
  try {
    await assert.rejects(ensureDeletable(["missing", "malformed"], ["0", ""]), (error: Error) => {
      assert.match(error.message, /未删除任何一项/);
      assert.match(error.message, /missing/);
      assert.match(error.message, /malformed/);
      assert.match(error.message, /根目录/);
      assert.match(error.message, /空文件夹 ID/);
      return true;
    });
    assert.deepEqual(calls, ["/v3/api/document/edit/get", "/v3/api/document/edit/get"]);
  } finally {
    restore();
  }
});
