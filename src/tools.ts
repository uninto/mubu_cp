// MCP 工具定义：参数由 zod 声明，SDK 负责生成 JSON Schema 并校验类型
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { formatDate, pageText, searchExcerpt } from "./format.ts";
import { docToMarkdown, markdownToOutline, richOutline, type OutlineItem } from "./markdown.ts";
import {
  apiPost,
  appendOutlineNodes,
  collaborationMemberId,
  deleteNode,
  ensureDeletable,
  ensureDoc,
  ensureFolder,
  ensureSourceFolder,
  listFolder,
  updateNode,
  outlineNodes,
  readDocument,
  validateNewOutline,
  type CreatedEntry,
  type ListResult,
  type SearchEntry,
  type SearchResult,
} from "./mubu-client.ts";

const DOC_PAGE_CHARS = 15000;
const SEARCH_LIMIT = 20;

// MCP 注解：未标注的工具按协议默认视为可能破坏性写入
const READ_ONLY = { readOnlyHint: true };
const ADDITIVE = { destructiveHint: false };

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

const docId = z.string().describe("文档 ID");
const parentFolderId = z.string().optional().describe("父文件夹 ID，根目录填 0");
// markdown 模式的格式语法，实现见 rich.ts
const RICH_SYNTAX = "；markdown 时支持幕布格式：**加粗** *斜体* ***粗斜体*** ~~删除~~ `代码` [=挖空=] <u>下划线</u> ==黄色高亮== "
  + "{bg-red|grey|olive|blue|pink|cyan}背景色{/bg-同色} {red|yellow|green|blue|purple}文字颜色{/同色} "
  + "[文字](https://…) [[本文档里同名节点]] [[文档ID#别的文档里同名节点]] 关联（节点文字须完全相同且唯一）；"
  + "#标签（# 前是开头、空白、标点或汉字，标签到空白或标点为止，如 #待办 中文#标签；C# 不算）；"
  + "节点开头可写 {h1}-{h3} 标题、{emoji:💡} 图标、[ ] / [x] 待办（花括号标记可连写，[ ] / [x] 后须有空格）；"
  + "待办日期写 {due:2026-01-31} 或 {due:2026-01-31 09:30}（本机时区，没写 [ ] 时自动成为待办），"
  + "可再加提醒 {remind:类型}：带时间的 on_target_time before_5_min before_10_min before_30_min before_1_hour before_2_hour before_1_day before_2_day，"
  + "只有日期的 day_09_00 before_1_day_09_00 before_2_day_09_00 before_3_day_09_00 before_7_day_09_00；"
  + "新建或追加时，节点下一行缩进写 > 文字 作为描述，修改时单独传 note；Markdown 表格写入为一张可编辑的幕布原生表格，单元格按纯文本处理，竖线和反引号前加反斜杠；"
  + "表格节点标记写在表头首个竖线前，读出的幕布图片保留在末行最后一个竖线后；"
  + "![说明](/本地绝对路径或~/路径) 上传图片挂到节点（PNG/JPEG/GIF），get_doc 读出的幕布图片网址可原样写回，外部图片网址转成链接；"
  + "描述中的网络图片转成链接，本地图片保留说明和路径文字；"
  + "格式可以嵌套，链接和关联也可以套格式（如 **[[节点]]**）；"
  + "要写字面符号时在前面加反斜杠，如 \\*\\* \\[[ \\# \\\\，读取结果里的字面符号也带反斜杠";
const TARGET = "要{action}的节点：照抄 mubu_get_doc 输出里该节点的完整文字（纯文字也可），必须在文档里唯一；"
  + "重名或与多行节点开头相同时用 mubu_get_doc 的 include_ids 拿到 ID，写 id:XXXX";
const contentFormat = z.enum(["text", "markdown"]).optional();

function checkLists(name: string, ...groups: unknown[]) {
  // null 是幕布给出的空列表；字段全部缺失才是无法确认的响应。
  const present = groups.filter(group => group !== undefined);
  const validId = (id: unknown) => typeof id === "string" ? Boolean(id.trim()) : Number.isFinite(id);
  if (!present.length || present.some(group => group !== null && (!Array.isArray(group)
    || group.some(entry => !validId(entry?.id))))) {
    throw new Error(`幕布${name}格式无效，无法确认条目`);
  }
}

export function registerTools(server: McpServer): void {
  server.registerTool("mubu_list_docs", {
    description: "列出指定目录下的幕布文件夹和文档，返回各项的 ID",
    annotations: READ_ONLY,
    inputSchema: z.object({
      folder_id: z.string().optional().describe("文件夹 ID，不填则列根目录"),
    }),
  }, async ({ folder_id }) => {
    const data = await listFolder(folder_id);
    checkLists("目录列表", data?.folders, data?.documents);
    const folders = (data.folders || []).map((folder) => ({ ...folder, type: "folder" }));
    const docs = (data.documents || []).map((doc) => ({ ...doc, type: "doc" }));
    const lines = [...folders, ...docs].map((d) =>
      `${d.type === "folder" ? "📁" : "📄"} ${d.id} | ${d.name} | ${formatDate(d.updateTime)}`
    );
    return text(lines.join("\n") || "空");
  });

  server.registerTool("mubu_get_doc", {
    description: `读取幕布文档内容，转为 Markdown，可附带所在目录；超过 ${DOC_PAGE_CHARS} 字符分页返回。`
      + "格式按写入语法输出（如 **加粗** [=挖空=] {h2} [ ]），原生表格返回 Markdown，修改时传整张表格。无法转换的表格显示警告，请在幕布网页查看和修改",
    annotations: READ_ONLY,
    inputSchema: z.object({
      doc_id: docId,
      include_directory: z.boolean().optional().describe("是否同时返回所在目录，默认 false"),
      include_ids: z.boolean().optional().describe("每个节点行尾附 <!-- id:XXXX -->，默认 false；有重名节点要修改或删除时打开"),
      offset: z.number().int().optional().describe("从第几个字符开始读，默认 0；截断时返回值会给出下一页的 offset"),
    }),
  }, async ({ doc_id, include_directory, include_ids, offset = 0 }) => {
    if (offset < 0) throw new Error("offset 必须是非负整数");
    const data = await readDocument(doc_id);
    const md = pageText(docToMarkdown(data.name, outlineNodes(data), { docId: doc_id, includeIds: include_ids }), offset, DOC_PAGE_CHARS);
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

    type Hit = SearchEntry & { type: "doc" | "folder" };
    const search = async (keywords: string): Promise<Hit[]> => {
      const data = await apiPost<SearchResult>("/v3/api/list/search", { keywords });
      const docs = [data?.documents, data?.list, data?.results].find(group => group !== undefined);
      checkLists("搜索结果", docs, data?.folders);
      const documents = (docs ?? []).map((doc): Hit => ({ ...doc, type: "doc" }));
      const folders = (data.folders ?? []).map((folder): Hit => ({ ...folder, type: "folder" }));
      return [...documents, ...folders];
    };
    const lowerQuery = query.toLowerCase();
    const keywords = [...new Set(query.split(" "))];
    const [first, ...rest] = keywords;
    const terms = keywords.map((word) => word.toLowerCase());
    const key = (r: Hit) => `${r.type}:${r.id}`;
    let results = await search(first);
    for (const keyword of rest) {
      if (!results.length) break;
      const keys = new Set((await search(keyword)).map(key));
      results = results.filter(hit => keys.has(key(hit)));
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
    // 实测该接口忽略 page / pageSize（pageSize 3 也返回全部 13 篇，page 2 与 page 1 相同），一次即返回所有文档
    const data = await apiPost<ListResult>("/v3/api/list/get_all_documents_page", { page: 1, pageSize: 200 });
    checkLists("最近文档列表", data?.documents);
    const docs = data.documents ?? [];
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
      content_format: contentFormat.describe(`初始内容格式，默认 text${RICH_SYNTAX}`),
    }),
  }, async ({ folder_id, name, content, content_format = "text" }) => {
    const outline: OutlineItem[] = content_format === "markdown" ? richOutline(markdownToOutline(content ?? ""))
      : content ? [{ text: content }] : [];
    const localImages = content_format === "markdown" ? await validateNewOutline(outline) : undefined;
    const memberId = outline.length ? await collaborationMemberId() : null;
    await ensureFolder(folder_id || "0");
    const data = await apiPost<CreatedEntry | null>("/v3/api/list/create_doc", { folderId: folder_id || "0", name });
    const id = data?.doc?.id || data?.id;
    if (!id) throw new Error("幕布未返回新文档 ID，无法确认创建结果");
    if (memberId) {
      try {
        await appendOutlineNodes(id, outline, memberId, localImages);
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
    await ensureFolder(folder_id || "0");
    const data = await apiPost<CreatedEntry | null>("/v3/api/list/create_folder", { folderId: folder_id || "0", name });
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
    await ensureDoc(doc_id);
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
    await ensureSourceFolder(folder_id);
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
    await ensureDoc(doc_id);
    const data = await apiPost<CreatedEntry | null>("/v3/api/list/copy_doc", { id: doc_id });
    const id = data?.doc?.id || data?.docId || data?.id;
    // 复制可能已成功，不报错以免重试产生重复副本
    return text(id ? `文档已复制，新文档 ID: ${id}` : "复制请求已成功，但幕布未返回新文档 ID，请用 mubu_recent 查看副本");
  });

  server.registerTool("mubu_move", {
    description: "移动文档/文件夹到目标文件夹；文件夹不可移动到自身或子目录",
    inputSchema: z.object({
      type: z.enum(["doc", "folder"]).describe("移动对象类型"),
      id: z.string().describe("文档/文件夹 ID"),
      target_folder_id: z.string().describe("目标文件夹 ID，根目录填 0"),
    }),
  }, async ({ type, id, target_folder_id }) => {
    if (!target_folder_id.trim()) throw new Error("目标文件夹 ID 不能为空，根目录请填 0");
    if (type === "folder" && id === target_folder_id) throw new Error("不能将文件夹移动到自身");
    if (type === "doc") await ensureDoc(id);
    else await ensureSourceFolder(id);
    const target = target_folder_id === "0" ? undefined : await listFolder(target_folder_id);
    if (type === "folder" && target?.dir?.some((entry) => entry.id === id)) {
      throw new Error("不能将文件夹移动到其子目录");
    }
    await apiPost("/v3/api/list/custom/drag", { dst: null, src: [{ type, id }], folderId: target_folder_id });
    return text(`已移动到文件夹 ${target_folder_id}`);
  });

  server.registerTool("mubu_write_doc", {
    description: "向文档末尾追加内容并回读确认：默认追加一个顶层节点，markdown 格式可追加多级大纲。结果未确认时先按提示核对节点 ID，避免重复追加",
    annotations: ADDITIVE,
    inputSchema: z.object({
      doc_id: docId,
      text: z.string().describe("节点文本，或 content_format 为 markdown 时的 Markdown 内容"),
      note: z.string().optional().describe("备注（可选，仅 text 格式）"),
      content_format: contentFormat.describe(`内容格式，默认 text${RICH_SYNTAX}`),
    }),
  }, async ({ doc_id, text: body, note, content_format = "text" }) => {
    if (content_format === "markdown" && note !== undefined) {
      throw new Error("markdown 格式不支持 note 参数，请在节点下一行缩进写「> 描述」");
    }
    const outline: OutlineItem[] = content_format === "markdown" ? richOutline(markdownToOutline(body)) : [{ text: body, note }];
    if (!outline.length) throw new Error("Markdown 内容为空，没有可追加的节点");
    const memberId = await collaborationMemberId();
    const version = await appendOutlineNodes(doc_id, outline, memberId);
    return text(`已写入，最新版本: ${version ?? "未知"}`);
  });

  server.registerTool("mubu_update_node", {
    description: "修改文档里的一个已有节点并回读确认：用新内容整体替换它的文字、标题、图标和待办状态，子节点不变",
    annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: z.object({
      doc_id: docId,
      target: z.string().describe(TARGET.replace("{action}", "修改")),
      text: z.string().describe(`节点的完整新内容，没写的开头标记会被清除（如去掉 [ ] 就取消待办）；写了图片就替换节点原有图片，没写图片则保留原图${RICH_SYNTAX.replace("；markdown 时", "；")}`),
      note: z.string().optional().describe("新描述，支持和 text 一样的行内格式（不含开头标记）；不传则保留原描述，传空字符串则清空"),
    }),
  }, async ({ doc_id, target, text: body, note }) => {
    const version = await updateNode(doc_id, target, body, note, await collaborationMemberId());
    return text(`已修改，最新版本: ${version ?? "未知"}`);
  });

  server.registerTool("mubu_delete_node", {
    description: "删除文档里的一个节点及其全部子节点，并回读确认（会进入幕布的历史版本，但无法用本工具恢复，谨慎）",
    annotations: { destructiveHint: true },
    inputSchema: z.object({
      doc_id: docId,
      target: z.string().describe(TARGET.replace("{action}", "删除")),
    }),
  }, async ({ doc_id, target }) => {
    const { version, removed } = await deleteNode(doc_id, target, await collaborationMemberId());
    return text(`已删除 ${removed} 个节点（含子节点），最新版本: ${version ?? "未知"}`);
  });

  server.registerTool("mubu_batch_delete", {
    description: "删除一个或多个文档和文件夹（不可恢复，谨慎）；有任何一项已删除或找不到时整批不删并报错",
    annotations: { destructiveHint: true },
    inputSchema: z.object({
      doc_ids: z.array(z.string()).optional().describe("文档 ID 列表"),
      folder_ids: z.array(z.string()).optional().describe("文件夹 ID 列表"),
    }),
  }, async ({ doc_ids, folder_ids }) => {
    const docs = [...new Set(doc_ids)];
    const folders = [...new Set(folder_ids)];
    if (!docs.length && !folders.length) throw new Error("请至少提供一个 doc_ids 或 folder_ids");
    await ensureDeletable(docs, folders);
    await apiPost("/v3/api/list/batch_delete", { docs, folders, password: "" });
    return text(`已批量删除 ${docs.length + folders.length} 项`);
  });
}
