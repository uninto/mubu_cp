// MCP 工具定义：参数由 zod 声明，SDK 负责生成 JSON Schema 并校验类型
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { formatDate, pageText, searchExcerpt } from "./format.ts";
import { docToMarkdown, markdownToOutline, richOutline, type OutlineItem } from "./markdown.ts";
import {
  apiPost,
  appendOutlineNodes,
  collaborationMemberId,
  COPY_TARGET,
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
  type ListEntry,
  type ListResult,
  type SearchEntry,
  type SearchResult,
  type WriteResult,
  UnconfirmedWrite,
} from "./mubu-client.ts";

const DOC_PAGE_CHARS = 15000;
const SEARCH_LIMIT = 20;

// MCP 注解：未标注的工具按协议默认视为可能破坏性写入
const READ_ONLY = { readOnlyHint: true };
const ADDITIVE = { destructiveHint: false };

const entryLine = (icon: string, entry: ListEntry, inEncrypted = false) =>
  `${icon} ${entry.id} | ${entry.name || "（无标题）"}${entry.encrypted || inEncrypted ? "（已加密）" : ""} | ${formatDate(entry.updateTime)}`;

// 按 folderId 逐级向上拼出“我的文档 / …”，同时看上级有没有加密文件夹；查不到时写明原因，不编造路径。
function folderPath(folders: Map<string, ListEntry>, start: unknown): { path: string; encrypted: boolean } {
  const names: string[] = [];
  let encrypted = false;
  let id = start === undefined ? undefined : String(start);
  while (id !== "0") {
    const folder = id === undefined ? undefined : folders.get(id);
    if (!folder) return { path: id === undefined ? "目录未知" : `目录未知（找不到文件夹 ${id}）`, encrypted };
    if (names.length >= folders.size) return { path: `目录未知（文件夹 ${id} 的上级循环）`, encrypted };
    names.unshift(folder.name || "（无标题）");
    encrypted ||= Boolean(folder.encrypted);
    id = folder.folderId === undefined ? undefined : String(folder.folderId);
  }
  return { path: ["我的文档", ...names].join(" / "), encrypted };
}
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function writeMessage(status: string, { version, changedIds }: WriteResult) {
  const warning = changedIds?.length
    ? `。回读时发现其他节点（${changedIds.join("、")}）正文有变化，来源未知，请核对文档，勿重复提交`
    : "";
  return text(`${status}，最新版本: ${version ?? "未知"}${warning}`);
}

const docId = z.string().describe("文档 ID");
const parentFolderId = z.string().optional().describe("父文件夹 ID，默认根目录 0");
const TARGET = `用 mubu_get_doc 读取后，复制唯一的完整节点文字（纯文字也可）。重名时开 include_ids 后用 id:XXXX。若 ID 与正文冲突，${COPY_TARGET}。无法核对原表时请在幕布网页操作`;
const CONTENT_FORMAT = "text（默认，原样写成一个节点）或 markdown（多级大纲与幕布格式，语法见服务器说明）";

/** 服务器说明：使用流程与格式语法只写这一处，工具描述保持简短。语法实现见 rich.ts、markdown.ts */
export const INSTRUCTIONS = `幕布（mubu.com）大纲笔记。文档和文件夹 ID 从 mubu_list_docs、mubu_search、mubu_recent 获得，根目录 ID 为 0。
改节点时用 target 指定目标。${TARGET}。写入后会核对版本和大纲。若目标状态已达成或部分新增节点已存在，勿重复提交。提示“未确认”或其他节点正文有变化时，请先读文档核对。

格式语法（content_format=markdown 时写入；mubu_get_doc 按同一语法读出，可原样写回）：
- 结构：缩进列表即父子节点；读出时顶层节点写成“## 文字”，不代表标题（标题用 {h1}-{h3}）。节点下一行缩进写“> 文字”作描述。代码块写成带换行的纯文本节点（去掉围栏和语言标记，保留换行和缩进，不解析格式），可用来写多行段落。
- 表格：Markdown 表格写成幕布原生表格，单元格为纯文本，| 和 \` 前加 \\，开头标记写在表头首个 | 前。单元格内的 <br> 可由 MCP 读回，但幕布网页版会把两行连在一起。需要分行显示时请拆成多行表格。
- 行内：**粗** *斜* ***粗斜*** ~~删除~~ \`代码\` [=挖空=] <u>下划线</u> ==高亮== {red|yellow|green|blue|purple}字色{/同色} {bg-red|grey|olive|blue|pink|cyan}背景{/bg-同色} {formula:LaTeX}公式（花括号须配对，如 {formula:x^{2}}），可嵌套，如 **[[节点]]**。
- 链接与关联：[文字](https://…)，链接文字为纯文本，不解析其中的格式和公式，格式可套在链接外；[[本文档节点文字]]、[[文档ID#节点文字]]，目标文字须完全相同且唯一。
- 标签：#标签，# 前须是开头、空白、标点或汉字，到空白或标点为止（C# 不算）。
- 节点开头标记，可连写：{h1}-{h3} 标题，{emoji:💡} 图标，“[ ] ”/“[x] ”待办，{due:2026-01-31} 或 {due:2026-01-31 09:30} 截止（本机时区，自动成为待办），{remind:类型} 提醒。
  带时间的提醒：on_target_time before_5_min before_10_min before_30_min before_1_hour before_2_hour before_1_day before_2_day；只有日期的：day_09_00 before_1_day_09_00 before_2_day_09_00 before_3_day_09_00 before_7_day_09_00。
- 图片：![说明](/绝对路径或~/路径) 上传（路径不能含空格） PNG/JPEG/GIF 挂到节点；套在链接里的图片同样挂到节点，链接文字换成图片说明；读出的幕布图片网址可原样写回；外部图片转为链接。描述里的图片不上传：网络图片转链接，本地图片保留为文字。
- 字面符号前加 \\，如 \\*\\* \\[[ \\# \\\\；读出结果中的字面符号同样带 \\。`;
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

// 空白名称会建出无名对象或清掉原名，幕布不一定拒绝，这里先拦下
function requireName(name: string): void {
  if (!name.trim()) throw new Error("名称不能为空");
}

export function registerTools(server: McpServer): void {
  server.registerTool("mubu_list_docs", {
    description: "列出文件夹内的子文件夹和文档：首行是所在目录，之后每行 ID | 名称 | 更新日期；加密的名称后标（已加密），无法读写",
    annotations: READ_ONLY,
    inputSchema: z.object({
      folder_id: z.string().optional().describe("文件夹 ID，默认根目录"),
    }),
  }, async ({ folder_id }) => {
    const data = await listFolder(folder_id);
    checkLists("目录列表", data?.folders, data?.documents);
    // dir 是从根到当前文件夹的各级文件夹
    const here = folderPath(new Map((data.dir ?? []).map(folder => [String(folder.id), folder])), folder_id || "0");
    const lines = [...(data.folders ?? []).map(folder => entryLine("📁", folder, here.encrypted)), ...(data.documents ?? []).map(doc => entryLine("📄", doc, here.encrypted))];
    return text(`目录：${here.path}\n${lines.join("\n") || "空"}`);
  });

  server.registerTool("mubu_get_doc", {
    description: `读取文档为 Markdown（与写入同一语法），超过 ${DOC_PAGE_CHARS} 字符分页；表格节点修改时传整张表格，无法转换的表格只显示警告`,
    annotations: READ_ONLY,
    inputSchema: z.object({
      doc_id: docId,
      include_directory: z.boolean().optional().describe("附上所在目录路径"),
      include_ids: z.boolean().optional().describe("每个节点正文末尾附 <!-- id:XXXX -->，定位同名节点时用"),
      offset: z.number().int().optional().describe("分页起点，取上一页末尾提示的值"),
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
    description: `全文搜索文档和文件夹，标题匹配优先，最多 ${SEARCH_LIMIT} 条`,
    annotations: READ_ONLY,
    inputSchema: z.object({
      query: z.string().describe("关键词，空格分隔的多个词须同时命中"),
    }),
  }, async (args) => {
    const query = args.query.trim().replace(/\s+/g, " ");
    if (!query) return text("无结果");

    const search = async (keywords: string) => {
      const data = await apiPost<SearchResult>("/v3/api/list/search", { keywords });
      const docs = [data?.documents, data?.list, data?.results].find(group => group !== undefined);
      checkLists("搜索结果", docs, data?.folders);
      return { documents: docs ?? [], folders: data.folders ?? [] };
    };
    // 文档和文件夹可能同 ID，分别求交集，保留首词的摘要和顺序。
    const intersect = (hits: SearchEntry[], next: SearchEntry[]) => {
      if (!hits.length || !next.length) return [];
      const ids = new Set<string>();
      for (const { id } of next) ids.add(String(id));
      return hits.filter(entry => ids.has(String(entry.id)));
    };
    const keywords = [...new Set(query.split(" "))];
    // 所有关键词同时查询，请求队列限制同时最多 6 个读请求
    const [first, ...rest] = await Promise.all(keywords.map(search));
    let { documents, folders } = first;
    for (const next of rest) {
      documents = intersect(documents, next.documents);
      folders = intersect(folders, next.folders);
    }

    // 每档只保留可能展示的结果，同档沿用接口顺序。
    type Hit = { result: SearchEntry; icon: string };
    const exact: Hit[] = [], titles: Hit[] = [], body: Hit[] = [];
    const lowerQuery = query.toLowerCase();
    const terms = keywords.map(word => word.toLowerCase());
    for (const [entries, icon] of [[documents, "📄"], [folders, "📁"]] as const) {
      for (const result of entries) {
        const title = (result.name ?? "").toLowerCase();
        const group = title === lowerQuery ? exact : terms.every(term => title.includes(term)) ? titles : body;
        if (group.length < SEARCH_LIMIT) group.push({ result, icon });
      }
    }
    const lines = exact.concat(titles, body).slice(0, SEARCH_LIMIT).map(({ result, icon }) => {
      const hits = result.total ?? result.hits;
      const path = result.paths?.map(part => part.name).filter(Boolean).join(" / ");
      return [`${icon} ${result.id}`, result.name && result.name + (result.encrypted ? "（已加密）" : ""), hits && `命中${hits}`,
        searchExcerpt(result, keywords), path && `目录：${path}`].filter(Boolean).join(" | ");
    });
    const remaining = documents.length + folders.length - lines.length;
    if (remaining) lines.push(`…另有 ${remaining} 条未显示，请换更具体的关键词`);
    return text(lines.join("\n") || "无结果（新建或改名后几秒内可能搜不到，可稍后重试或用 mubu_list_docs 查看）");
  });

  server.registerTool("mubu_recent", {
    description: "最近编辑的 20 篇文档：ID | 名称 | 更新日期 | 所在目录；加密的名称后标（已加密），无法读写",
    annotations: READ_ONLY,
  }, async () => {
    // 实测该接口忽略 page / pageSize（pageSize 3 也返回全部 13 篇，page 2 与 page 1 相同），一次即返回所有文档
    const data = await apiPost<ListResult>("/v3/api/list/get_all_documents_page", { page: 1, pageSize: 200 });
    checkLists("最近文档列表", data?.documents);
    if (data.folders !== undefined) checkLists("最近文档的文件夹列表", data.folders);
    // 同一响应带全部文件夹，按 folderId 逐级向上拼出路径，不再额外请求
    const folders = new Map((data.folders ?? []).map(folder => [String(folder.id), folder]));
    const docs = data.documents ?? [];
    docs.sort((a, b) => (b.updateTime || 0) - (a.updateTime || 0));
    const lines = docs.slice(0, 20).map(doc => {
      const { path, encrypted } = folderPath(folders, doc.folderId);
      return `${entryLine("📄", doc, encrypted)} | ${path}`;
    });
    return text(lines.join("\n") || "空");
  });

  server.registerTool("mubu_create_doc", {
    description: "新建文档，可带初始内容",
    annotations: ADDITIVE,
    inputSchema: z.object({
      folder_id: parentFolderId,
      name: z.string().describe("文档标题"),
      content: z.string().optional().describe("初始内容"),
      content_format: contentFormat.describe(CONTENT_FORMAT),
    }),
  }, async ({ folder_id, name, content, content_format = "text" }) => {
    requireName(name);
    const outline: OutlineItem[] = content_format === "markdown" ? richOutline(markdownToOutline(content ?? ""))
      : content ? [{ text: content }] : [];
    // 正文校验会上传本地图片，须等父目录检查通过后再做，免得目录不存在时留下孤立图片；都在建文档之前
    const [memberId] = await Promise.all([
      outline.length ? collaborationMemberId() : null,
      ensureFolder(folder_id || "0"),
    ]);
    const validated = content_format === "markdown" ? await validateNewOutline(outline) : undefined;
    const data = await apiPost<CreatedEntry | null>("/v3/api/list/create_doc", { folderId: folder_id || "0", name });
    const id = data?.doc?.id || data?.id;
    if (!id) throw new Error("幕布未返回新文档 ID，无法确认创建结果");
    const created = `文档已创建，ID: ${id}`;
    if (memberId) {
      try {
        const result = await appendOutlineNodes(id, outline, memberId, validated?.images, validated?.docs, true);
        if (result.changedIds) return writeMessage(created, result);
      } catch (error) {
        // 写入请求发出前失败就是没写；发出后回读不到结果才是未确认
        const state = error instanceof UnconfirmedWrite ? "写入未确认" : "未写入";
        throw new Error(`${created}；初始正文${state}：${(error as Error).message}`);
      }
    }
    return text(created);
  });

  server.registerTool("mubu_create_folder", {
    description: "新建文件夹",
    annotations: ADDITIVE,
    inputSchema: z.object({
      folder_id: parentFolderId,
      name: z.string().describe("文件夹名"),
    }),
  }, async ({ folder_id, name }) => {
    requireName(name);
    await ensureFolder(folder_id || "0");
    const data = await apiPost<CreatedEntry | null>("/v3/api/list/create_folder", { folderId: folder_id || "0", name });
    const id = data?.folder?.id || data?.id;
    if (!id) throw new Error("幕布未返回新文件夹 ID，无法确认创建结果，请先用 mubu_list_docs 检查再重试");
    return text(`文件夹已创建，ID: ${id}`);
  });

  server.registerTool("mubu_rename", {
    description: "重命名文档或文件夹",
    inputSchema: z.object({
      type: z.enum(["doc", "folder"]).describe("对象类型"),
      id: z.string().describe("文档或文件夹 ID"),
      name: z.string().describe("新名称"),
    }),
  }, async ({ type, id, name }) => {
    requireName(name);
    if (type === "doc") {
      await ensureDoc(id);
      await apiPost("/v3/api/list/rename_doc", { documentId: id, name });
      return text(`文档已重命名为：${name}`);
    }
    await ensureSourceFolder(id);
    await apiPost("/v3/api/list/rename_folder", { id, folderId: id, name });
    return text(`文件夹已重命名为：${name}`);
  });

  server.registerTool("mubu_copy_doc", {
    description: "复制文档，返回副本 ID",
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
    description: "移动文档或文件夹到目标文件夹（文件夹不能移入自身或子目录）",
    inputSchema: z.object({
      type: z.enum(["doc", "folder"]).describe("移动对象类型"),
      id: z.string().describe("文档或文件夹 ID"),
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
    description: "在文档末尾追加节点；结果未确认时先按提示核对，勿重复追加",
    annotations: ADDITIVE,
    inputSchema: z.object({
      doc_id: docId,
      text: z.string().describe("text 格式为一个节点的文字，markdown 格式可写多级大纲"),
      note: z.string().optional().describe("节点描述，仅 text 格式；markdown 在节点下写缩进的 > 行"),
      content_format: contentFormat.describe(CONTENT_FORMAT),
    }),
  }, async ({ doc_id, text: body, note, content_format = "text" }) => {
    if (content_format === "markdown" && note !== undefined) {
      throw new Error("markdown 格式不支持 note 参数，请在节点下一行缩进写「> 描述」");
    }
    if (content_format !== "markdown" && body === "" && !note) throw new Error("内容为空，没有可追加的节点");
    const outline: OutlineItem[] = content_format === "markdown" ? richOutline(markdownToOutline(body)) : [{ text: body, note }];
    if (!outline.length) throw new Error("Markdown 内容为空，没有可追加的节点");
    const memberId = await collaborationMemberId();
    return writeMessage("已写入", await appendOutlineNodes(doc_id, outline, memberId));
  });

  server.registerTool("mubu_update_node", {
    description: "整体替换一个节点的文字、开头标记和图片，子节点不变；表格节点只能用整张表格替换",
    annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: z.object({
      doc_id: docId,
      target: z.string().describe(TARGET),
      text: z.string().describe("完整新内容，按服务器说明的格式语法；没写的开头标记会清除，写了图片则替换原图，没写则保留"),
      note: z.string().optional().describe("新描述，支持行内格式；不传保留，空字符串清空"),
    }),
  }, async ({ doc_id, target, text: body, note }) => {
    return writeMessage("已修改", await updateNode(doc_id, target, body, note, await collaborationMemberId()));
  });

  server.registerTool("mubu_delete_node", {
    description: "删除一个节点及其全部子节点（只能在幕布网页的历史版本中找回）",
    annotations: { destructiveHint: true },
    inputSchema: z.object({
      doc_id: docId,
      target: z.string().describe(TARGET),
    }),
  }, async ({ doc_id, target }) => {
    const result = await deleteNode(doc_id, target, await collaborationMemberId());
    return writeMessage(`已删除 ${result.removed} 个节点（含子节点）`, result);
  });

  server.registerTool("mubu_batch_delete", {
    description: "删除文档和文件夹（不可恢复）；任一项找不到或已删除则整批不删",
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
