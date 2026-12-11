// 幕布内部接口（api2.mubu.com）：请求、鉴权、读文档、追加大纲节点
import { htmlToRich, htmlToText, type MubuNode, type OutlineItem } from "./markdown.ts";
import { parseRichPrefix, randomId, renderRichText, type MentionTarget, type RichPrefix } from "./rich.ts";

const API_BASE = "https://api2.mubu.com";
const REQUEST_TIMEOUT_MS = 15000;

// 幕布接口没有公开类型定义：以下类型只列出用到的字段（均按可缺失处理），仅做编译期约束，
// 运行时靠调用处的缺失检查和写后回读核对兜底

/** 列表接口里的文档或文件夹 */
export interface ListEntry {
  id: string;
  name?: string;
  updateTime?: number;
}

export interface ListResult {
  folders?: ListEntry[];
  documents?: ListEntry[];
}

/** 搜索接口的单条结果；不同版本把结果放在 documents / list / results 里 */
export interface SearchEntry extends ListEntry {
  snippet?: string;
  nodes?: MubuNode[];
  total?: number;
  hits?: number;
  paths?: { name?: string }[];
}

export interface SearchResult {
  documents?: SearchEntry[];
  list?: SearchEntry[];
  results?: SearchEntry[];
  folders?: SearchEntry[];
}

/** 新建、复制接口返回的 ID，不同接口放的位置不同 */
export interface CreatedEntry {
  id?: string;
  docId?: string;
  doc?: { id?: string };
  folder?: { id?: string };
}

export interface DocumentData {
  name?: string;
  definition?: string | Definition;
  baseVersion?: number;
  directory?: { name?: string }[];
}

export interface Definition {
  nodes?: MubuNode[];
}

/** T 由调用处声明，默认 unknown，强制调用处写明要读的字段 */
export async function apiPost<T = unknown>(path: string, body: object = {}, headers: Record<string, string> = {}): Promise<T> {
  const token = process.env.MUBU_JWT_TOKEN?.trim();
  if (!token) {
    throw new Error("未设置环境变量 MUBU_JWT_TOKEN。请从浏览器 localStorage 复制 mubu.com 的 Jwt-Token，在 ~/.zshrc 中 export 后重启 MCP 客户端。");
  }

  const resp = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "jwt-token": token,
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`API 返回非 JSON: ${text.substring(0, 200)}`);
  }

  if (json.code !== 0) {
    const msg = json.msg || json.message || "未知错误";
    if (/token|jwt|auth|login|登录/i.test(msg)) {
      throw new Error(`鉴权失败 (${msg})，MUBU_JWT_TOKEN 可能过期，请重新获取。`);
    }
    throw new Error(`API 错误 code=${json.code}: ${msg}`);
  }

  return json.data;
}

// Token 来自环境变量，进程内账号不变，查一次即可；失败不缓存，下次重查
let memberIdPromise: Promise<string> | undefined;
export function collaborationMemberId(): Promise<string> {
  memberIdPromise ??= apiPost<{ id?: string | number } | null>("/v3/api/user/info", { enhance: true }).then((account) => {
    if (!account?.id) throw new Error("幕布账号接口未返回用户 ID，无法提交新增节点");
    return String(account.id);
  }).catch((error: unknown) => {
    memberIdPromise = undefined;
    throw error;
  });
  return memberIdPromise;
}

export function readDocument(docId: string) {
  return apiPost<DocumentData>("/v3/api/document/edit/get", { docId, password: "", isFromDocDir: true });
}

/** 文档大纲；没有 nodes 数组时报错，免得接口格式变了被当成空文档（回读核对会误判删除成功） */
export function outlineNodes(document: DocumentData): MubuNode[] {
  const { definition } = document;
  const parsed = typeof definition === "string" ? (definition ? JSON.parse(definition) as Definition : undefined) : definition;
  if (Array.isArray(parsed?.nodes)) return parsed.nodes;
  // 新建后还没写过的文档版本为 0，没有大纲；删光节点后幕布返回 {}（实测）
  if (document.baseVersion === 0 || (parsed && Object.keys(parsed).length === 0)) return [];
  throw new Error("幕布返回的文档格式不认识（没有大纲 nodes），接口可能变了，请检查 MCP 是否需要更新");
}

/** 提交给幕布协同接口的节点 */
interface CreatedNode {
  id: string;
  taskStatus: number;
  text: string;
  note?: string;
  heading?: number;
  emoji?: string;
  modified: number;
  children: CreatedNode[];
}

const asHtml = (value: string) => `<span>${value.replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r\n?/g, "\n")}</span>`; // 换行存原样 \n，同 rich.ts 的 plain

/** 先分配 id、拆出开头标记，关联才能指向同一批新建的节点 */
interface PreparedNode {
  id: string;
  item: OutlineItem;
  prefix: RichPrefix;
  children: PreparedNode[];
}

function prepareNode(item: OutlineItem): PreparedNode {
  return {
    id: randomId(),
    item,
    prefix: item.rich ? parseRichPrefix(item.text) : { text: item.text },
    children: (item.children ?? []).map(prepareNode),
  };
}

function buildNode({ id, item, prefix, children }: PreparedNode, resolve: (label: string) => MentionTarget): CreatedNode {
  const node: CreatedNode = {
    id,
    taskStatus: prefix.taskStatus ?? 0,
    text: item.rich ? renderRichText(prefix.text, resolve) : asHtml(prefix.text),
    modified: Date.now(),
    children: children.map((child) => buildNode(child, resolve)),
  };
  if (prefix.heading) node.heading = prefix.heading;
  if (prefix.emoji) node.emoji = prefix.emoji;
  // markdown 写入的描述（> 行）同样支持格式；text 模式的 note 原样写入
  if (item.note) node.note = item.rich ? renderRichText(item.note, resolve) : asHtml(item.note);
  return node;
}

// 跨文档关联写作 [[文档ID#节点文字]]
const CROSS_MENTION = /^([\w-]+)#([\s\S]+)$/;

type ExternalDocs = Map<string, MubuNode[] | Error>;

/** 先读出文字里跨文档关联用到的文档；读取失败先记下，解析到它时再报错 */
async function loadMentionDocs(docId: string, texts: (string | undefined)[]): Promise<ExternalDocs> {
  const ids = new Set<string>();
  for (const text of texts) {
    for (const [, id] of (text ?? "").matchAll(/\[\[([\w-]+)#/g)) if (id !== docId) ids.add(id);
  }
  const docs: ExternalDocs = new Map();
  await Promise.all([...ids].map(async (id) => {
    try {
      docs.set(id, outlineNodes(await readDocument(id)));
    } catch (error) {
      docs.set(id, error instanceof Error ? error : new Error(String(error)));
    }
  }));
  return docs;
}

function labelIndex(nodes: MubuNode[] = [], index = new Map<string, string[]>()) {
  for (const node of nodes) {
    const label = htmlToText(node.text).trim();
    if (node.id) index.set(label, [...(index.get(label) ?? []), node.id]);
    labelIndex(node.children, index);
  }
  return index;
}

function uniqueId(ids: string[] | undefined, label: string, where: string): string {
  if (ids?.length === 1) return ids[0];
  throw new Error(ids?.length ? `关联目标「${label}」在${where}里有 ${ids.length} 个同名节点，无法确定指向哪个`
    : `找不到关联目标「${label}」：${where}里没有文字完全相同的节点`);
}

// [[文字]] 关联本文档里纯文本完全相同的唯一节点（含同一批新建的）；[[文档ID#文字]] 关联别的文档；找不到或有重名就报错
export function mentionResolver(docId: string, existing: MubuNode[], prepared: PreparedNode[], external: ExternalDocs = new Map()) {
  const index = labelIndex(existing);
  const add = (label: string, id: string) => index.set(label, [...(index.get(label) ?? []), id]);
  // 只为算出新节点的纯文本，跨文档关联显示的是目标文字
  const draftLabel = (label: string): MentionTarget => ({ docId, nodeId: "", label: label.trim().match(CROSS_MENTION)?.[2] ?? label });
  const walkPrepared = (nodes: PreparedNode[]) => nodes.forEach((node) => {
    const html = node.item.rich ? renderRichText(node.prefix.text, draftLabel) : asHtml(node.prefix.text);
    add(htmlToText(html).trim(), node.id);
    walkPrepared(node.children);
  });
  walkPrepared(prepared);
  return (raw: string): MentionTarget => {
    const label = raw.trim();
    const cross = label.match(CROSS_MENTION);
    // 本文档里恰好有整段同名节点（如「C#基础」）时按本文档处理
    if (!cross || index.has(label) || cross[1] === docId) {
      const local = cross?.[1] === docId && !index.has(label) ? cross[2].trim() : label;
      return { docId, nodeId: uniqueId(index.get(local), local, "本文档"), label: local };
    }
    const [, targetDoc, text] = cross;
    const nodes = external.get(targetDoc);
    if (nodes instanceof Error) throw new Error(`关联目标文档 ${targetDoc} 读取失败：${nodes.message}`);
    if (!nodes) throw new Error(`关联目标文档 ${targetDoc} 未加载`);
    const target = text.trim();
    return { docId: targetDoc, nodeId: uniqueId(labelIndex(nodes).get(target), target, `文档 ${targetDoc} `), label: target };
  };
}

function matchesOutlineNode(expected: CreatedNode, saved: MubuNode | undefined): boolean {
  return !!saved && saved.id === expected.id && saved.text === expected.text
    && (!expected.note || saved.note === expected.note)
    && (saved.taskStatus ?? 0) === expected.taskStatus
    && saved.heading === expected.heading && saved.emoji === expected.emoji
    && (saved.children?.length ?? 0) === expected.children.length
    && expected.children.every((child, index) => matchesOutlineNode(child, saved.children?.[index]));
}

// 读出文档大纲和版本号；版本缺失时无法安全提交协同事件
async function loadOutline(docId: string): Promise<{ version: number; nodes: MubuNode[] }> {
  const document = await readDocument(docId);
  const version = document.baseVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw new Error("幕布未返回有效的版本，无法安全修改文档");
  }
  return { version, nodes: outlineNodes(document) };
}

// 事件格式与幕布网页编辑器发出的一致（create / update / delete）
function postEvents(docId: string, version: number, memberId: string, events: object[]) {
  return apiPost("/v3/api/colla/events", { memberId, type: "CHANGE", version, documentId: docId, events },
    { "x-reg-entrance": `https://mubu.com/app/edit/home/${docId}` });
}

// 写入已回读确认后才取版本号：缺失时返回 undefined 由调用处显示「未知」，不报错，免得重试造成重复写入
const savedVersion = (document: DocumentData) => (Number.isInteger(document.baseVersion) ? document.baseVersion : undefined);

// 在文档末尾追加顶层节点，提交后回读确认已持久化，返回最新版本号
export async function appendOutlineNodes(docId: string, outline: OutlineItem[], memberId: string): Promise<number | undefined> {
  const { version, nodes } = await loadOutline(docId);
  const prepared = outline.map(prepareNode);
  const texts: string[] = [];
  const collect = (items: OutlineItem[]) => items.forEach((item) => {
    if (item.rich) texts.push(item.text, item.note ?? "");
    collect(item.children ?? []);
  });
  collect(outline);
  const resolve = mentionResolver(docId, nodes, prepared, await loadMentionDocs(docId, texts));
  const created = prepared.map((item, offset) => {
    const index = nodes.length + offset;
    return { index, parentId: null, node: buildNode(item, resolve), path: ["nodes", index] };
  });

  await postEvents(docId, version, memberId, [{ name: "create", created }]);

  const saved = await readDocument(docId);
  const createdIds = new Set(created.map(({ node }) => node.id));
  const savedNodes = outlineNodes(saved).filter((node) => node.id && createdIds.has(node.id));
  if (savedNodes.length !== created.length || created.some(({ node }, index) => !matchesOutlineNode(node, savedNodes[index]))) {
    throw new Error("未确认新增节点已持久化，请检查文档后再重试");
  }
  return savedVersion(saved);
}

export interface FoundNode {
  node: MubuNode;
  path: (string | number)[];
  parentId: string | null;
  index: number;
}

function walkNodes(nodes: MubuNode[], visit: (found: FoundNode) => void, path: (string | number)[] = ["nodes"], parentId: string | null = null) {
  nodes.forEach((node, index) => {
    const nodePath = [...path, index];
    visit({ node, path: nodePath, parentId, index });
    walkNodes(node.children ?? [], visit, [...nodePath, "children"], node.id ?? null);
  });
}

// 修改、删除事件按 id 提交，节点没有 id 时无法安全修改
function requireId(node: MubuNode): string {
  if (!node.id) throw new Error("目标节点没有 ID，无法安全修改，请在幕布网页里操作");
  return node.id;
}

/**
 * 定位唯一节点：id:XXXX（或整行照抄带 <!-- id:XXXX --> 的 get_doc 输出）按 ID 找；
 * 否则按文字找，可以写纯文字，也可以照抄 get_doc 输出的带格式写法（含开头标记）
 */
export function findNode(nodes: MubuNode[], target: string, docId?: string): FoundNode {
  const id = target.trim().match(/^id:([\w-]+)$|<!-- id:([\w-]+) -->$/);
  if (id) {
    let match: FoundNode | undefined;
    walkNodes(nodes, (found) => { if (found.node.id === (id[1] ?? id[2])) match = found; });
    if (!match) throw new Error(`找不到 ID 为 ${id[1] ?? id[2]} 的节点`);
    return match;
  }
  const wanted = parseRichPrefix(target.trim()).text.trim();
  const hits: FoundNode[] = [];
  walkNodes(nodes, (found) => {
    if (htmlToText(found.node.text).trim() === wanted || htmlToRich(found.node.text, docId).trim() === wanted) hits.push(found);
  });
  if (hits.length !== 1) {
    throw new Error(hits.length ? `「${wanted}」在文档里有 ${hits.length} 个同名节点，无法确定要改哪个；用 mubu_get_doc 的 include_ids 拿到 ID 后写 id:XXXX`
      : `找不到节点「${wanted}」：请照抄 mubu_get_doc 输出里该节点的文字`);
  }
  return hits[0];
}

function findById(nodes: MubuNode[], id: string): MubuNode | undefined {
  let match: MubuNode | undefined;
  walkNodes(nodes, ({ node }) => { if (node.id === id) match = node; });
  return match;
}

/**
 * 用新内容整体替换一个节点的文字、标题、图标、待办状态（语法同 markdown 写入）；
 * 没写的开头标记会被清除。note 支持同样的行内格式；不传则保留原描述，传空字符串则清空。
 */
export async function updateNode(docId: string, target: string, text: string, note: string | undefined, memberId: string): Promise<number | undefined> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path } = findNode(nodes, target, docId);
  const id = requireId(node);
  const prefix = parseRichPrefix(text.trim());
  const resolve = mentionResolver(docId, nodes, [], await loadMentionDocs(docId, [text, note]));
  const updated: Record<string, unknown> = {
    id,
    text: renderRichText(prefix.text, resolve),
    taskStatus: prefix.taskStatus ?? 0,
    heading: prefix.heading ?? 0,
    emoji: prefix.emoji ?? "",
    modified: Date.now(),
  };
  // 描述在幕布里和正文存法相同，格式语法也相同（不含开头标记）
  if (note !== undefined) updated.note = note ? renderRichText(note, resolve) : "";
  const original = Object.fromEntries(Object.keys(updated).map((key) => [key, (node as Record<string, unknown>)[key]]));

  await postEvents(docId, version, memberId, [{ name: "update", updated: [{ updated, original, path }] }]);

  const saved = await readDocument(docId);
  const savedNode = findById(outlineNodes(saved), id);
  const persisted = savedNode && savedNode.text === updated.text
    && (savedNode.taskStatus ?? 0) === updated.taskStatus
    && (savedNode.heading ?? 0) === updated.heading
    && (savedNode.emoji ?? "") === updated.emoji
    && (note === undefined || (savedNode.note ?? "") === updated.note);
  if (!persisted) throw new Error("未确认节点修改已持久化，请检查文档后再重试");
  return savedVersion(saved);
}

/** 删除一个节点及其全部子节点 */
export async function deleteNode(docId: string, target: string, memberId: string): Promise<{ version: number | undefined; removed: number }> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path, parentId, index } = findNode(nodes, target, docId);
  const id = requireId(node);
  let removed = 0;
  walkNodes([node], () => { removed += 1; });

  await postEvents(docId, version, memberId, [{ name: "delete", deleted: [{ parentId, index, node, path }] }]);

  const saved = await readDocument(docId);
  if (findById(outlineNodes(saved), id)) {
    throw new Error("未确认节点已删除，请检查文档后再重试");
  }
  return { version: savedVersion(saved), removed };
}
