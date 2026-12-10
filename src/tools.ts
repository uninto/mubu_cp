// MCP 工具定义：参数由 zod 声明，SDK 负责生成 JSON Schema 并校验类型
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { formatDate, pageText, searchExcerpt } from "./format.ts";
import { docToMarkdown, markdownToOutline, type OutlineItem } from "./markdown.ts";
import {
  apiPost,
  appendOutlineNodes,
  collaborationMemberId,
  parseDefinition,
  readDocument,
} from "./mubu-client.ts";

const DOC_PAGE_CHARS = 15000;
const SEARCH_LIMIT = 20;

// MCP 注解：未标注的工具按协议默认视为可能破坏性写入
const READ_ONLY = { readOnlyHint: true };
const ADDITIVE = { destructiveHint: false };

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

const docId = z.string().describe("文档 ID");
const parentFolderId = z.string().optional().describe("父文件夹 ID，根目录填 0");
const contentFormat = z.enum(["text", "markdown"]).optional();

export function registerTools(server: McpServer): void {
  server.registerTool("mubu_list_docs", {
    description: "列出指定目录下的幕布文件夹和文档，返回各项的 ID",
    annotations: READ_ONLY,
    inputSchema: z.object({
      folder_id: z.string().optional().describe("文件夹 ID，不填则列根目录"),
    }),
  }, async ({ folder_id }) => {
    const data = await apiPost("/v3/api/list/get", folder_id ? { folderId: folder_id } : {});
    const folders = (data.folders || []).map((folder: object) => ({ ...folder, type: "folder" }));
    const docs = data.documents || [];
    const lines = [...folders, ...docs].map((d) =>
      `${d.type === "folder" ? "📁" : "📄"} ${d.id} | ${d.name} | ${formatDate(d.updateTime)}`
    );
    return text(lines.join("\n") || "空");
  });

  server.registerTool("mubu_get_doc", {
    description: `读取幕布文档内容，转为 Markdown，可附带所在目录；超过 ${DOC_PAGE_CHARS} 字符分页返回`,
    annotations: READ_ONLY,
    inputSchema: z.object({
      doc_id: docId,
      include_directory: z.boolean().optional().describe("是否同时返回所在目录，默认 false"),
      offset: z.number().int().optional().describe("从第几个字符开始读，默认 0；截断时返回值会给出下一页的 offset"),
    }),
  }, async ({ doc_id, include_directory, offset }) => {
    const data = await readDocument(doc_id);
    const definition = parseDefinition(data.definition || {});
    const md = pageText(docToMarkdown(data.name, definition?.nodes || []), offset ?? 0, DOC_PAGE_CHARS);
    const content = [{ type: "text" as const, text: md }];
    if (include_directory) {
      const directory = data.directory;
      const hasPath = Array.isArray(directory)
        && directory.every((folder) => typeof folder?.name === "string" && folder.name.trim());
      const path = hasPath ? ["我的文档", ...directory.map((folder) => folder.name)].join(" / ") : "幕布未返回所在目录";
      content.push({ type: "text", text: `目录：${path}` });
    }
    return { content };
  });

  server.registerTool("mubu_search", {
    description: `全文搜索幕布文档和文件夹，标题匹配优先，最多返回 ${SEARCH_LIMIT} 条`,
    annotations: READ_ONLY,
    inputSchema: z.object({
      query: z.string().describe("搜索关键词；多个词用空格分隔时返回同时包含所有词的结果"),
    }),
  }, async (args) => {
    const query = args.query.trim().replace(/\s+/g, " ");
    if (!query) return text("无结果");

    const search = async (keywords: string): Promise<any[]> => {
      const data = await apiPost("/v3/api/list/search", { keywords });
      const documents = (data.documents || data.list || data.results || []).map((doc: object) => ({ ...doc, type: "doc" }));
      const folders = (data.folders || []).map((folder: object) => ({ ...folder, type: "folder" }));
      return [...documents, ...folders];
    };
    const lowerQuery = query.toLowerCase();
    const terms = lowerQuery.split(" ");
    let results = await search(query);
    // 幕布按整句匹配，多词整句无结果时改为逐词搜索取交集
    if (!results.length && terms.length > 1) {
      const [first, ...rest] = await Promise.all(terms.map(search));
      const key = (r: any) => `${r.type}:${r.id}`;
      const restKeys = rest.map((list) => new Set(list.map(key)));
      results = first.filter((r) => restKeys.every((keys) => keys.has(key(r))));
    }
    const ranked = results.map((result) => {
      const title = (result.name ?? "").toLowerCase();
      const rank = title === lowerQuery ? 0 : terms.every((term) => title.includes(term)) ? 1 : 2;
      return { result, rank };
    });
    ranked.sort((a, b) => a.rank - b.rank);

    const lines = ranked.slice(0, SEARCH_LIMIT).map(({ result }) => {
      const hits = result.total ?? result.hits;
      const path = result.paths?.map((part: { name?: string }) => part.name).filter(Boolean).join(" / ");
      return [`${result.type === "folder" ? "📁" : "📄"} ${result.id}`, result.name, hits && `命中${hits}`,
        searchExcerpt(result, terms), path && `目录：${path}`].filter(Boolean).join(" | ");
    });
    if (ranked.length > SEARCH_LIMIT) lines.push(`…另有 ${ranked.length - SEARCH_LIMIT} 条未显示，请换更具体的关键词`);
    return text(lines.join("\n") || "无结果");
  });

  server.registerTool("mubu_recent", {
    description: "最近编辑的文档",
    annotations: READ_ONLY,
  }, async () => {
    // shortcut: 只取第一页（200 篇）再按更新时间排序，文档更多时需翻页
    const data = await apiPost("/v3/api/list/get_all_documents_page", { page: 1, pageSize: 200 });
    const docs: { id: string; name: string; updateTime?: number }[] = data.documents || [];
    docs.sort((a, b) => (b.updateTime || 0) - (a.updateTime || 0));
    const lines = docs.slice(0, 20).map((d) => `📄 ${d.id} | ${d.name} | ${formatDate(d.updateTime)}`);
    return text(lines.join("\n") || "空");
  });

  server.registerTool("mubu_create_doc", {
    description: "新建文档，可将初始 Markdown 转为多级大纲",
    annotations: ADDITIVE,
    inputSchema: z.object({
      folder_id: parentFolderId,
      name: z.string().describe("文档标题"),
      content: z.string().optional().describe("初始内容（可选）"),
      content_format: contentFormat.describe("初始内容格式，默认 text"),
    }),
  }, async ({ folder_id, name, content, content_format = "text" }) => {
    const outline: OutlineItem[] = content_format === "markdown" ? markdownToOutline(content ?? "")
      : content ? [{ text: content }] : [];
    const memberId = outline.length ? await collaborationMemberId() : null;
    const data = await apiPost("/v3/api/list/create_doc", { folderId: folder_id || "0", name });
    const id = data?.doc?.id || data?.id;
    if (!id) throw new Error("幕布未返回新文档 ID，无法确认创建结果");
    if (memberId) {
      try {
        await appendOutlineNodes(id, outline, memberId);
      } catch (error) {
        throw new Error(`文档已创建，ID: ${id}；初始正文写入未确认：${(error as Error).message}`);
      }
    }
    return text(`文档已创建，ID: ${id}`);
  });

  server.registerTool("mubu_create_folder", {
    description: "新建文件夹",
    annotations: ADDITIVE,
    inputSchema: z.object({
      folder_id: parentFolderId,
      name: z.string().describe("文件夹名"),
    }),
  }, async ({ folder_id, name }) => {
    const data = await apiPost("/v3/api/list/create_folder", { folderId: folder_id || "0", name });
    const id = data?.folder?.id || data?.id;
    if (!id) throw new Error("幕布未返回新文件夹 ID，无法确认创建结果，请先用 mubu_list_docs 检查再重试");
    return text(`文件夹已创建，ID: ${id}`);
  });

  server.registerTool("mubu_rename_doc", {
    description: "重命名文档",
    inputSchema: z.object({
      doc_id: docId,
      name: z.string().describe("新标题"),
    }),
  }, async ({ doc_id, name }) => {
    await apiPost("/v3/api/list/rename_doc", { documentId: doc_id, name });
    return text(`文档已重命名为：${name}`);
  });

  server.registerTool("mubu_rename_folder", {
    description: "重命名文件夹",
    inputSchema: z.object({
      folder_id: z.string().describe("文件夹 ID"),
      name: z.string().describe("新名称"),
    }),
  }, async ({ folder_id, name }) => {
    await apiPost("/v3/api/list/rename_folder", { id: folder_id, folderId: folder_id, name });
    return text(`文件夹已重命名为：${name}`);
  });

  server.registerTool("mubu_copy_doc", {
    description: "复制文档",
    annotations: ADDITIVE,
    inputSchema: z.object({
      doc_id: z.string().describe("源文档 ID"),
    }),
  }, async ({ doc_id }) => {
    const data = await apiPost("/v3/api/list/copy_doc", { id: doc_id });
    const id = data?.doc?.id || data?.docId || data?.id;
    // 复制可能已成功，不报错以免重试产生重复副本
    return text(id ? `文档已复制，新文档 ID: ${id}` : "复制请求已成功，但幕布未返回新文档 ID，请用 mubu_recent 查看副本");
  });

  server.registerTool("mubu_move", {
    description: "移动文档/文件夹到目标文件夹",
    inputSchema: z.object({
      type: z.enum(["doc", "folder"]).describe("移动对象类型"),
      id: z.string().describe("文档/文件夹 ID"),
      target_folder_id: z.string().describe("目标文件夹 ID，根目录填 0"),
    }),
  }, async ({ type, id, target_folder_id }) => {
    await apiPost("/v3/api/list/custom/drag", { dst: null, src: [{ type, id }], folderId: target_folder_id });
    return text(`已移动到文件夹 ${target_folder_id}`);
  });

  server.registerTool("mubu_write_doc", {
    description: "向文档末尾追加内容并回读确认：默认追加一个顶层节点，markdown 格式可追加多级大纲",
    annotations: ADDITIVE,
    inputSchema: z.object({
      doc_id: docId,
      text: z.string().describe("节点文本，或 content_format 为 markdown 时的 Markdown 内容"),
      note: z.string().optional().describe("备注（可选，仅 text 格式）"),
      content_format: contentFormat.describe("内容格式，默认 text"),
    }),
  }, async ({ doc_id, text: body, note, content_format = "text" }) => {
    if (content_format === "markdown" && note !== undefined) {
      throw new Error("markdown 格式不支持 note，请把备注写进 Markdown 内容");
    }
    const outline: OutlineItem[] = content_format === "markdown" ? markdownToOutline(body) : [{ text: body, note }];
    if (!outline.length) throw new Error("Markdown 内容为空，没有可追加的节点");
    const memberId = await collaborationMemberId();
    const version = await appendOutlineNodes(doc_id, outline, memberId);
    return text(`已写入，最新版本: ${version}`);
  });

  server.registerTool("mubu_batch_delete", {
    description: "删除一个或多个文档和文件夹（不可恢复，谨慎）",
    annotations: { destructiveHint: true },
    inputSchema: z.object({
      doc_ids: z.array(z.string()).optional().describe("文档 ID 列表"),
      folder_ids: z.array(z.string()).optional().describe("文件夹 ID 列表"),
    }),
  }, async ({ doc_ids: docs = [], folder_ids: folders = [] }) => {
    if (!docs.length && !folders.length) throw new Error("请至少提供一个 doc_ids 或 folder_ids");
    await apiPost("/v3/api/list/batch_delete", { docs, folders, password: "" });
    return text(`已批量删除 ${docs.length + folders.length} 项`);
  });
}
