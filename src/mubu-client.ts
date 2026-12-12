// 幕布内部接口（api2.mubu.com）：请求、鉴权、读文档、追加大纲节点
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { imageSize } from "./images.ts";
import { isTable, readTable, renderTable } from "./table.ts";
import {
  htmlToRich, htmlToText, IMAGE_HOST, plainText, indentNodeContent, singleTable, codeBlockText, nodeContentToMarkdown, splitImages, ROOT_TABLE,
  type MubuImage, type MubuNode, type OutlineItem,
} from "./markdown.ts";
import { parseRichPrefix, randomId, renderRichText, taskDate, type MentionTarget, type RichPrefix } from "./rich.ts";

const API_BASE = "https://api2.mubu.com";
const REQUEST_TIMEOUT_MS = 15000;
// 仿照网页版：读请求并发、不间隔（网页加载时同时发出约 20 个）；写请求独占，按顺序提交。
const MAX_PARALLEL_READS = 6;
const READ_PATHS = new Set(["/v3/api/user/info", "/v3/api/document/edit/get", "/v3/api/list/get",
  "/v3/api/list/search", "/v3/api/list/get_all_documents_page"]);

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
  /** 列文件夹时返回的所在路径（含该文件夹自身）；deleted 非 0 表示已删除（实测删除后为 2） */
  dir?: { id: string; deleted?: number }[];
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

interface Definition {
  nodes?: MubuNode[];
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// 原生 TimeoutError 也有数字 code，只有幕布明确拒绝的请求才能跳过回读。
/** 写入请求已发出、但回读没能确认结果：可能已写入，不能直接重试 */
export class UnconfirmedWrite extends Error {}

class MubuRejection extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

// 同一 MCP 进程内，API 和幕布图片共用一个先进先出队列：读请求最多 MAX_PARALLEL_READS 个同时进行，
// 写请求等前面的请求读完响应体才发出，后面的请求再等它完成，写后回读能看到结果。
// 暂停期间拒绝请求，绝不延后重放写入。
const waiting: { write: boolean; start: () => void }[] = [];
let active = 0;
let writing = false;
let pauseUntil = 0;
let pauseReason = "";

function pauseRequests(response: Response, reason: string, code?: number): MubuRejection {
  const retry = response.headers.get("Retry-After")?.trim() ?? "";
  const now = Date.now();
  const until = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  // 没给或给错 Retry-After 时默认暂停 60 秒；给了 0 就不暂停
  pauseUntil = Number.isFinite(until) && until >= now ? until : now + 60_000;
  pauseReason = reason;
  const seconds = Math.ceil((pauseUntil - now) / 1000);
  return new MubuRejection(seconds ? `${reason}，已暂停请求 ${seconds} 秒，未自动重试` : `${reason}，未自动重试`, code);
}

function startWaiting() {
  while (waiting.length && !writing && (waiting[0].write ? active === 0 : active < MAX_PARALLEL_READS)) {
    const next = waiting.shift()!;
    active++;
    writing = next.write;
    next.start();
  }
}

const isRead = (url: string) => url.startsWith(IMAGE_HOST) || url.startsWith(API_BASE) && READ_PATHS.has(url.slice(API_BASE.length));

async function request<T>(url: string, init: RequestInit, consume: (response: Response) => Promise<T>, ignorePause = false): Promise<T> {
  const write = !isRead(url);
  await new Promise<void>(start => { waiting.push({ write, start }); startWaiting(); });
  try {
    const remaining = pauseUntil - Date.now();
    if (remaining <= 0) pauseUntil = 0;
    else if (!ignorePause) throw new MubuRejection(`${pauseReason}，请求已暂停，剩余 ${Math.ceil(remaining / 1000)} 秒，本次未发送`);
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    // 图片地址的 401、403 只说明这张图读不到，不代表登录失效，交给 consume 报本次错误。
    const denied = url.startsWith(API_BASE) && [401, 403].includes(response.status);
    if (denied || response.status === 429 || response.status === 503 && response.headers.has("Retry-After")) {
      const reason = response.status === 429 ? "幕布限流" : response.status === 503 ? "服务暂不可用" : "访问被拒绝，请检查登录状态和权限";
      const rejection = pauseRequests(response, `HTTP ${response.status}，${reason}`);
      await response.text();
      if (response.status === 503) throw new Error(rejection.message);
      throw rejection;
    }
    return await consume(response);
  } finally {
    active--;
    if (write) writing = false;
    startWaiting();
  }
}

/** T 由调用处声明，默认 unknown，强制调用处写明要读的字段 */
export async function apiPost<T = unknown>(path: string, body: object = {}, headers: Record<string, string> = {}, ignorePause = false): Promise<T> {
  const token = process.env.MUBU_JWT_TOKEN?.trim();
  if (!token) {
    throw new Error("未设置环境变量 MUBU_JWT_TOKEN。请从浏览器 localStorage 复制 mubu.com 的 Jwt-Token，在 ~/.zshrc 中 export 后重启 MCP 客户端。");
  }

  return request(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "jwt-token": token,
      ...headers,
    },
    body: JSON.stringify(body),
  }, parseResponse<T>, ignorePause);
}

async function parseResponse<T>(resp: Response): Promise<T> {
  const text = await resp.text();
  const http = resp.ok ? "" : `HTTP ${resp.status}，`;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${http}API 返回非 JSON: ${text.substring(0, 200)}`);
  }

  if (!isObject(json) || typeof json.code !== "number") {
    throw new Error(`${http}幕布未返回有效的 API 状态码`);
  }
  if (json.code !== 0) {
    const msg = String(json.msg || json.message || "未知错误");
    // 实测登录失效返回 code=2（msg 为 Login Expired）；其他错误码按单词判断（驼峰先拆开，下划线算分隔），回显的 ID（如 docauth3）或 author 之类的词不算
    if (json.code === 2 || json.code !== 16 && /(?<![A-Za-z])(?:token|jwt|auth|login|unauthori[sz]ed)(?![a-z])|登录|鉴权|未授权/i.test(msg.replace(/([a-z])([A-Z])/g, "$1 $2"))) {
      throw pauseRequests(resp, `${http}鉴权失败 (code=${json.code}: ${msg})，请检查 MUBU_JWT_TOKEN`, json.code);
    }
    // 实测加密文档或加密文件夹里的文档，读、改名、移动、复制都返回 2003 Password Empty!
    if (json.code === 2003) throw new MubuRejection(`${http}文档已加密（或在加密文件夹里），无法通过 MCP 读取或修改，请先在幕布网页里取消加密 (code=2003)`, json.code);
    throw new MubuRejection(`${http}API 错误 code=${json.code}: ${msg}`, json.code);
  }
  if (!resp.ok) throw new Error(`幕布 API 请求失败（HTTP ${resp.status}）`);

  return json.data as T;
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

/** afterWrite：写入结果不明时的那次回读，即使写入刚触发了暂停也要发出，才能确认是否已写入 */
export async function readDocument(docId: string, afterWrite = false): Promise<DocumentData> {
  if (!docId.trim()) throw new Error("文档 ID 不能为空");
  try {
    const data = await apiPost<DocumentData>("/v3/api/document/edit/get", { docId, password: "", isFromDocDir: true }, {}, afterWrite);
    if (!isObject(data) || (typeof data.name !== "string" && !Number.isInteger(data.baseVersion)
      && typeof data.definition !== "string" && !isObject(data.definition))) {
      throw new Error(`幕布未返回有效的文档数据，无法确认文档 ${docId} 存在`);
    }
    return data;
  } catch (error) {
    // 实测文档已删除或 ID 不存在时幕布返回 code 16，msg 只有「用户ID:文档ID」
    if (error instanceof MubuRejection && error.code === 16) {
      throw new Error(`找不到文档 ${docId}：可能已删除、ID 有误或没有访问权限（幕布 code=16）`);
    }
    throw error;
  }
}

// 实测幕布对已删除的文档、文件夹改名、复制、移动、在其中新建、再次删除都照样返回成功，
// 所以这些操作前先确认对象还在，免得报假成功或在回收站里生成看不见的副本

/** 列出文件夹内容，同时确认它存在且未删除；不传或传 "0" 列根目录 */
export async function listFolder(folderId?: string): Promise<ListResult> {
  const root = !folderId || folderId === "0";
  const data = await apiPost<ListResult>("/v3/api/list/get", root ? {} : { folderId });
  if (root) return data;
  if (!Array.isArray(data?.dir)) throw new Error("幕布返回的目录格式不认识（没有 dir），接口可能变了，请检查 MCP 是否需要更新");
  const self = data.dir.find((entry) => entry.id === folderId);
  if (!self || self.deleted) throw new Error(`找不到文件夹 ${folderId}：可能已删除或 ID 有误`);
  return data;
}

export async function ensureFolder(folderId: string): Promise<void> {
  if (folderId !== "0") await listFolder(folderId);
}

export async function ensureSourceFolder(folderId: string): Promise<void> {
  if (!folderId.trim()) throw new Error("无法操作空文件夹 ID");
  if (folderId === "0") throw new Error("无法操作根目录（文件夹 ID 为 0）");
  await listFolder(folderId);
}

export async function ensureDoc(docId: string): Promise<void> {
  const data = await readDocument(docId);
  if (data.definition === undefined && typeof data.name === "string") return;
  try {
    outlineNodes(data);
  } catch (error) {
    throw new Error(`无法确认文档 ${docId} 存在：${errorMessage(error)}`, { cause: error });
  }
}

/** 批量删除前逐个确认；有任何一项找不到就整批不删，列出问题 ID */
export async function ensureDeletable(docIds: string[], folderIds: string[]): Promise<void> {
  const checks = [
    ...docIds.map(id => ({ label: `文档 ${id}`, pending: ensureDoc(id) })),
    ...folderIds.map(id => ({ label: `文件夹 ${id}`, pending: ensureSourceFolder(id) })),
  ];
  const problems = (await Promise.allSettled(checks.map(({ pending }) => pending)))
    .flatMap((result, i) => result.status === "rejected"
      ? [`${checks[i].label}：${errorMessage(result.reason)}`]
      : []);
  if (problems.length) throw new Error(`未删除任何一项，以下对象无法确认存在：\n${problems.join("\n")}`);
}

function isOutlineNode(value: unknown): value is MubuNode {
  return isObject(value) && (value.children == null || (Array.isArray(value.children) && value.children.every(isOutlineNode)));
}

/** 文档大纲；无法识别的结构不能用于读出或核对写入结果 */
export function outlineNodes(document: DocumentData): MubuNode[] {
  const { definition } = document;
  const missing = definition == null || definition === "";
  // 新建后还没写过的文档版本为 0，没有大纲；删光节点后幕布返回 {}（实测）
  if (document.baseVersion === 0 && missing) return [];
  const parsed: unknown = typeof definition === "string" && !missing ? JSON.parse(definition) : definition;
  if (isObject(parsed)) {
    // 删光节点后是 {}；网页里新建、还没输入的文档只有样式字段（均为实测）
    if (Object.keys(parsed).every((key) => key === "customStyle" || key === "colorScheme")) return [];
    if (Array.isArray(parsed.nodes) && parsed.nodes.every(isOutlineNode)) return parsed.nodes;
  }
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
  images?: MubuImage[];
  imageLayouts?: { count: number }[];
  deadline?: number;
  remindAt?: number;
  deadlineType?: string;
  remindType?: string;
  modified: number;
  children: CreatedNode[];
}

type ImageFile = Omit<MubuImage, "id">;
type LocalImage = { bytes: Buffer; size: ReturnType<typeof imageSize> };

async function readLocalImage(src: string): Promise<LocalImage> {
  const path = src.replace(/^~(?=\/)/, homedir());
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw new Error(`读取本地图片失败：${path}（${(error as Error).message}）`);
  }
  return { bytes, size: imageSize(bytes) };
}

/** 所有附件都可读后再上传，同一来源只处理一次。 */
async function loadImages(sources: string[], validatedImages?: Map<string, LocalImage>): Promise<Map<string, ImageFile>> {
  const files = new Map<string, ImageFile>();
  const local = new Map<string, LocalImage>();
  const unique = [...new Set(sources)];
  // 幕布图片是读请求，交给队列并发；遇到 429 时排队中的请求不会发出。
  const remote = Promise.allSettled(unique.filter(src => src.startsWith(IMAGE_HOST)).map(async src => {
    const size = await request(src, {}, async resp => {
      if (!resp.ok) {
        await resp.text();
        throw new Error(`读取幕布图片失败（HTTP ${resp.status}）：${src}`);
      }
      return imageSize(new Uint8Array(await resp.arrayBuffer()));
    });
    return [src, { uri: src.slice(IMAGE_HOST.length), ...size }] as const;
  }));
  try {
    for (const src of unique) {
      if (!src.startsWith(IMAGE_HOST)) local.set(src, validatedImages?.get(src) ?? await readLocalImage(src));
    }
  } catch (error) {
    await remote;
    throw error;
  }
  // 等全部已发出的请求返回再报错，工具结束后不留在途请求。
  for (const result of await remote) {
    if (result.status === "rejected") throw result.reason;
    files.set(...result.value);
  }
  for (const [src, { bytes, size }] of local) {
    const data = await apiPost<{ fileId?: string } | null>("/v3/api/document/upload_img_base64", { data: bytes.toString("base64") });
    if (!data?.fileId) throw new Error(`幕布未返回图片地址，上传未确认：${src}`);
    files.set(src, { uri: data.fileId, ...size });
  }
  return files;
}

const imageFields = (sources: string[], files: Map<string, ImageFile>) => {
  const images = sources.map((src) => ({ id: randomId(), ...files.get(src)! }));
  return { images, imageLayouts: [{ count: images.length }] };
};

const sameImages = (expected: MubuImage[] | undefined, saved: MubuImage[] | undefined) =>
  (expected ?? []).map((image) => image.uri).join("\n") === (saved ?? []).map((image) => image.uri).join("\n");

const asHtml = (value: string) => `<span>${value.replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r\n?/g, "\n")}</span>`; // 换行存原样 \n，同 rich.ts 的 plain

/** 先分配 id、拆出开头标记，关联才能指向同一批新建的节点 */
interface PreparedNode {
  id: string;
  item: OutlineItem;
  prefix: RichPrefix;
  children: PreparedNode[];
}

/** 正文按格式语法转换；代码块正文原样写入 */
const richText = (item: OutlineItem) => item.rich === true && !item.code;

function prepareNode(item: OutlineItem): PreparedNode {
  return {
    id: randomId(),
    item,
    prefix: richText(item) ? parseRichPrefix(item.text) : { text: item.text },
    children: (item.children ?? []).map(prepareNode),
  };
}

type PendingImages = Map<CreatedNode, string[]>;

function buildNode({ id, item, prefix, children }: PreparedNode, resolve: (label: string, exclude?: string) => MentionTarget, pending: PendingImages): CreatedNode {
  const date = taskDate(prefix);
  const node: CreatedNode = {
    id,
    // 与幕布网页一致：设了日期的节点自动成为待办
    taskStatus: prefix.taskStatus ?? (date ? 1 : 0),
    ...date,
    text: item.table ? renderTable(item.table)
      : richText(item) ? renderRichText(prefix.text, label => resolve(label, id)) : asHtml(prefix.text),
    modified: Date.now(),
    children: children.map((child) => buildNode(child, resolve, pending)),
  };
  if (prefix.heading) node.heading = prefix.heading;
  if (prefix.emoji) node.emoji = prefix.emoji;
  if (item.images?.length) pending.set(node, item.images);
  // markdown 写入的描述（> 行）同样支持格式；text 模式的 note 原样写入
  if (item.note) node.note = item.rich ? renderRichText(item.note, resolve) : asHtml(item.note);
  return node;
}

// 跨文档关联写作 [[文档ID#节点文字]]
const CROSS_MENTION = /^([\w-]+)#([\s\S]+)$/;

type ExternalDocs = Map<string, MubuNode[] | Error>;

/** 先读出文字里跨文档关联用到的文档（docs 里已有的不再读）；读取失败先记下，解析到它时再报错 */
async function resolveMentions(docId: string, existing: MubuNode[], prepared: PreparedNode[], texts: (string | undefined)[], docs: ExternalDocs = new Map()) {
  const local = lazyLabelIndex(existing, prepared);
  const ids = new Set<string>();
  for (const text of texts) {
    if (!text?.includes("[[")) continue;
    renderRichText(text, label => {
      const id = label.trim().match(CROSS_MENTION)?.[1];
      if (id && id !== docId && !docs.has(id) && !local().has(label.trim())) ids.add(id);
      return { docId, nodeId: "", label };
    });
  }
  await Promise.all([...ids].map(async (id) => {
    try {
      docs.set(id, outlineNodes(await readDocument(id)));
    } catch (error) {
      docs.set(id, error instanceof Error ? error : new Error(String(error)));
    }
  }));
  return buildMentionResolver(docId, local, docs);
}

function addLabel(index: Map<string, string[]>, label: string, id: string) {
  const ids = index.get(label);
  if (ids) ids.push(id);
  else index.set(label, [id]);
}

const searchableText = (node: MubuNode) => plainText(node.text)?.trim();

function labelIndex(nodes: MubuNode[] = [], index = new Map<string, string[]>()) {
  for (const node of nodes) {
    const label = node.id && searchableText(node);
    if (node.id && label !== undefined) addLabel(index, label, node.id);
    if (node.children?.length) labelIndex(node.children, index);
  }
  return index;
}

function uniqueId(ids: string[] | undefined, label: string, where: string): string {
  if (ids?.length === 1) return ids[0];
  throw new Error(ids?.length ? `关联目标「${label}」在${where}里有 ${ids.length} 个同名节点，无法确定指向哪个`
    : `找不到关联目标「${label}」：${where}里没有文字完全相同的节点`);
}

function lazyLabelIndex(existing: MubuNode[], prepared: PreparedNode[]) {
  let index: Map<string, string[]> | undefined;
  return () => {
    if (index) return index;
    const saved = labelIndex(existing);
    if (!prepared.length) return index = saved;
    let previous = saved;
    const seen = new Set<string>();
    // 新节点的标题可能包含关联，反复核对到「#」的解释与最终标题一致。
    while (true) {
      const lookups = new Map<string, boolean>();
      const draftLabel = (raw: string): MentionTarget => {
        const label = raw.trim();
        const cross = label.match(CROSS_MENTION);
        const local = previous.has(label);
        if (cross) lookups.set(label, local);
        return { docId: "", nodeId: "", label: cross && !local ? cross[2].trim() : label };
      };
      const labels = new Map([...saved].map(([label, ids]) => [label, [...ids]]));
      const walkPrepared = (nodes: PreparedNode[]) => nodes.forEach((node) => {
        const label = node.item.table ? node.item.table.map(row => row.join("\t")).join("\n")
          : htmlToText(richText(node.item) ? renderRichText(node.prefix.text, draftLabel) : asHtml(node.prefix.text));
        addLabel(labels, label.trim(), node.id);
        walkPrepared(node.children);
      });
      walkPrepared(prepared);
      if ([...lookups].every(([label, local]) => labels.has(label) === local)) return index = labels;
      const decisions = JSON.stringify([...lookups.values()]);
      if (seen.has(decisions)) throw new Error("新节点的关联标题互相影响，无法唯一确定含 # 的关联目标");
      seen.add(decisions);
      previous = labels;
    }
  };
}

function buildMentionResolver(docId: string, localIndex: ReturnType<typeof lazyLabelIndex>, external?: ExternalDocs) {
  const indexes = new Map<string, Map<string, string[]>>();
  return (raw: string, exclude?: string): MentionTarget => {
    const index = localIndex();
    const label = raw.trim();
    const cross = label.match(CROSS_MENTION);
    // 本文档里恰好有整段同名节点（如「C#基础」）时按本文档处理
    if (!cross || index.has(label) || cross[1] === docId) {
      const local = cross?.[1] === docId && !index.has(label) ? cross[2].trim() : label;
      const candidates = index.get(local)?.filter(id => id !== exclude);
      return { docId, nodeId: uniqueId(candidates, local, "本文档"), label: local };
    }
    const [, targetDoc, text] = cross;
    if (!external) return { docId, nodeId: "", label: text };
    const nodes = external.get(targetDoc);
    if (nodes instanceof Error) throw new Error(`关联目标文档 ${targetDoc} 读取失败：${nodes.message}`);
    if (!nodes) throw new Error(`关联目标文档 ${targetDoc} 未加载`);
    const target = text.trim();
    let labels = indexes.get(targetDoc);
    if (!labels) {
      labels = labelIndex(nodes);
      indexes.set(targetDoc, labels);
    }
    return { docId: targetDoc, nodeId: uniqueId(labels.get(target), target, `文档 ${targetDoc} `), label: target };
  };
}

// [[文字]] 关联本文档里纯文本完全相同的唯一节点（含同一批新建的）；[[文档ID#文字]] 关联别的文档；找不到或有重名就报错
export function mentionResolver(docId: string, existing: MubuNode[], prepared: PreparedNode[], external: ExternalDocs = new Map()) {
  return buildMentionResolver(docId, lazyLabelIndex(existing, prepared), external);
}

/** 正文和描述里可能含关联的文字 */
function mentionTexts(prepared: PreparedNode[], texts: string[] = []): string[] {
  for (const { item, prefix, children } of prepared) {
    if (item.rich) {
      if (!item.table && !item.code && prefix.text.includes("[[")) texts.push(prefix.text);
      if (item.note?.includes("[[")) texts.push(item.note);
    }
    mentionTexts(children, texts);
  }
  return texts;
}

/** 创建文档前检查初始正文，跨文档关联也先读目标文档核对，免得建了空文档才报错。 */
export async function validateNewOutline(outline: OutlineItem[]): Promise<{ images: Map<string, LocalImage>; docs: ExternalDocs }> {
  const prepared = outline.map(prepareNode);
  const docs: ExternalDocs = new Map();
  const resolve = await resolveMentions("", [], prepared, mentionTexts(prepared), docs);
  const localSources = new Set<string>();
  const validateNode = ({ id, item, prefix, children }: PreparedNode) => {
    if (item.rich) {
      taskDate(prefix);
      if (!item.table && !item.code) renderRichText(prefix.text, label => resolve(label, id));
      if (item.note) renderRichText(item.note, resolve);
    }
    for (const src of item.images ?? []) {
      if (!src.startsWith(IMAGE_HOST)) localSources.add(src);
    }
    children.forEach(validateNode);
  };
  prepared.forEach(validateNode);
  const images = new Map(await Promise.all([...localSources].map(async (src) => [src, await readLocalImage(src)] as const)));
  return { images, docs };
}

const sameTaskDate = (expected: MubuNode, saved: MubuNode) => (saved.deadline ?? 0) === (expected.deadline ?? 0)
  && (!expected.deadlineType || saved.deadlineType === expected.deadlineType)
  && (saved.remindAt ?? 0) === (expected.remindAt ?? 0) && (saved.remindType ?? "") === (expected.remindType ?? "");

function matchesOutlineNode(expected: MubuNode, saved: MubuNode | undefined): boolean {
  return !!saved && saved.id === expected.id && saved.text === expected.text
    && (expected.note ?? "") === (saved.note ?? "")
    && (saved.taskStatus ?? 0) === (expected.taskStatus ?? 0)
    && (saved.heading ?? 0) === (expected.heading ?? 0) && (saved.emoji ?? "") === (expected.emoji ?? "")
    && sameTaskDate(expected, saved)
    && sameImages(expected.images, saved.images)
    && (saved.children?.length ?? 0) === (expected.children?.length ?? 0)
    && (expected.children ?? []).every((child, index) => matchesOutlineNode(child, saved.children?.[index]));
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
export async function appendOutlineNodes(
  docId: string, outline: OutlineItem[], memberId: string, validatedImages?: Map<string, LocalImage>, knownDocs?: ExternalDocs,
): Promise<number | undefined> {
  const { version, nodes } = await loadOutline(docId);
  const prepared = outline.map(prepareNode);
  const resolve = await resolveMentions(docId, nodes, prepared, mentionTexts(prepared), new Map(knownDocs));
  const pending: PendingImages = new Map();
  const created = prepared.map((item, offset) => {
    const index = nodes.length + offset;
    return { index, parentId: null, node: buildNode(item, resolve, pending), path: ["nodes", index] };
  });
  // 全部正文、日期和关联都通过校验后才上传附件。
  if (pending.size) {
    const files = await loadImages([...pending.values()].flat(), validatedImages);
    for (const [node, sources] of pending) Object.assign(node, imageFields(sources, files));
  }

  // 响应中断时服务端可能已落盘。只回读同一批 ID，绝不自动重发。
  let status = "已提交";
  try {
    await postEvents(docId, version, memberId, [{ name: "create", created }]);
  } catch (error) {
    if (error instanceof MubuRejection) throw error;
    status = `结果未知（${errorMessage(error)}）`;
  }
  try {
    const saved = await readDocument(docId, true);
    const savedNodes = outlineNodes(saved);
    if (savedNodes.length !== nodes.length + created.length || nodes.some((node, i) => savedNodes[i].id !== node.id)
      || created.some(({ node, index }) => !matchesOutlineNode(node, savedNodes[index]))) {
      throw new Error("回读的节点与提交内容不一致");
    }
    return savedVersion(saved);
  } catch (error) {
    const reason = errorMessage(error);
    throw new UnconfirmedWrite(`文档 ${docId} 的新增请求${status}，回读未确认：${reason}。请先检查节点 ID ${created.map(({ node }) => node.id).join("、")} 再重试`, { cause: error });
  }
}

interface FoundNode {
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
function requireId(node: MubuNode, role = "目标节点", action = "无法安全修改，请在幕布网页里操作"): string {
  if (node.id) return node.id;
  const label = (plainText(node.text) ?? "").trim().replace(/\s+/g, " ");
  throw new Error(`${role}${label ? `「${label.length > 30 ? label.slice(0, 30) + "…" : label}」` : ""}没有 ID，${action}`);
}

function nodeTargetVariants({ node, path }: FoundNode, docId?: string, rich?: string): string[] {
  const depth = path.filter((part) => part === "children").length;
  const content = nodeContentToMarkdown(node, docId, rich).trim();
  const table = isTable(node.text);
  const indented = indentNodeContent(content, depth, table);
  if (table) return [content, indented];
  const marker = depth === 0 ? "## " : "- ";
  return [content, indented, (marker + indented).trimEnd()];
}

/**
 * 定位唯一节点：id:XXXX（或整行照抄带 <!-- id:XXXX --> 的 get_doc 输出）按 ID 找；
 * 否则按文字找，可以写纯文字，也可以照抄 get_doc 输出的带格式写法（含开头标记）
 */
export function findNode(nodes: MubuNode[], target: string, docId?: string): FoundNode {
  const wanted = target.trim();
  const explicitId = wanted.match(/^id:([\w-]+)$/)?.[1];
  const annotation = wanted.match(/(?:^|\s)<!-- id:([\w-]+) -->$/);
  const id = explicitId ?? annotation?.[1];
  const byId = id ? findById(nodes, id) : undefined;
  if (id && !byId) throw new Error(`找不到 ID 为 ${id} 的节点`);
  if (explicitId && byId) return byId;
  if (annotation && byId && !nodeTargetVariants(byId, docId).includes(wanted.slice(0, annotation.index).trimEnd())) {
    throw new Error(`无法确定目标：ID 为 ${id} 的节点与所给正文不一致，请重新读取文档或只用 id:${id}`);
  }
  if (byId) {
    // 纯文字也可能恰好以 ID 注释结尾，不能因此选中另一个节点。
    walkNodes(nodes, ({ node }) => {
      if (node !== byId.node && searchableText(node) === wanted) {
        throw new Error("无法确定目标：ID 注释与另一节点的正文冲突，请用 id:XXXX 指定节点");
      }
    });
    return byId;
  }

  const hits: FoundNode[] = [];
  let partial = false;
  if (wanted) {
    walkNodes(nodes, (found) => {
      const { node } = found;
      const plain = searchableText(node);
      if (plain === undefined) return;
      // 节点 HTML 只转换一次，按文字定位时要遍历整篇文档。
      const rich = htmlToRich(node.text, docId).trim();
      const variants = [plain, rich, ...nodeTargetVariants(found, docId, rich)];
      if (variants.includes(wanted)) {
        hits.push(found);
      } else if (variants.some(value => value.startsWith(wanted + "\n"))) {
        partial = true;
      }
    });
  }
  if (partial && hits.length) throw new Error("无法确定目标：所给文字也是多行节点的开头，请用 id:XXXX 指定节点");
  if (hits.length !== 1) {
    throw new Error(hits.length ? `「${wanted}」在文档里有 ${hits.length} 个同名节点，无法确定要改哪个；用 mubu_get_doc 的 include_ids 拿到 ID 后写 id:XXXX`
      : `找不到节点「${wanted}」：请照抄 mubu_get_doc 输出里该节点的文字`);
  }
  const found = hits[0];
  return found.node.id ? findById(nodes, found.node.id)! : found;
}

function findById(nodes: MubuNode[], id: string): FoundNode | undefined {
  let match: FoundNode | undefined;
  walkNodes(nodes, (found) => {
    if (found.node.id !== id) return;
    if (match) throw new Error(`节点 ID ${id} 重复，无法安全定位节点`);
    match = found;
  });
  return match;
}

async function submitAndRead(docId: string, id: string, version: number, memberId: string, event: object) {
  try {
    await postEvents(docId, version, memberId, [event]);
  } catch (error) {
    if (error instanceof MubuRejection) throw error;
    const reason = errorMessage(error);
    throw new Error(`文档 ${docId} 变更结果未知：${reason}。请先核对节点 ${id} 再重试`, { cause: error });
  }
  try {
    const saved = await readDocument(docId, true);
    return { nodes: outlineNodes(saved), version: savedVersion(saved) };
  } catch (error) {
    const reason = errorMessage(error);
    throw new Error(`文档 ${docId} 变更已提交，节点 ${id} 回读未确认：${reason}。请先核对节点再重试`, { cause: error });
  }
}

/**
 * 用新内容整体替换一个节点的文字、标题、图标、待办状态（语法同 markdown 写入）；
 * 没写的开头标记会被清除。note 支持同样的行内格式；不传则保留原描述，传空字符串则清空。
 */
export async function updateNode(docId: string, target: string, text: string, note: string | undefined, memberId: string): Promise<number | undefined> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path, parentId } = findNode(nodes, target, docId);
  const id = requireId(node);
  // 即使用 ID 定位，也不能用读取时的警告覆盖未能解析的原表。
  readTable(node.text);
  // get_doc 在顶层表格前加的分隔标记，照抄回来时去掉
  const trimmed = text.trim();
  const input = trimmed.startsWith(ROOT_TABLE) ? trimmed.slice(ROOT_TABLE.length).trim() : trimmed;
  const parsed = singleTable(input);
  const table = parsed?.table;
  if (!table && isTable(node.text)) throw new Error("目标是表格节点，新内容须是一张 Markdown 表格；如需改成其他内容，请在幕布网页里操作");
  // 代码块正文原样写入：不解析开头标记、格式、关联和图片
  const code = parsed ? undefined : codeBlockText(input);
  const { text: body, images: sources = [] } = parsed ?? (code === undefined ? splitImages(input) : { text: code });
  const prefix: RichPrefix = code === undefined ? parseRichPrefix(body) : { text: code };
  const date = taskDate(prefix);
  const description = note === undefined ? undefined : splitImages(note, false).text;
  const resolve = await resolveMentions(docId, nodes, [], [table || code !== undefined ? undefined : prefix.text, description]);
  const updated: Record<string, unknown> = {
    id,
    text: table ? renderTable(table) : code !== undefined ? asHtml(code) : renderRichText(prefix.text, label => resolve(label, id)),
    taskStatus: prefix.taskStatus ?? (date ? 1 : 0),
    heading: prefix.heading ?? 0,
    emoji: prefix.emoji ?? "",
    // 没写 {due} 就清除日期，与网页清除日期时发的字段一致
    deadline: date?.deadline ?? 0,
    remindAt: date?.remindAt ?? 0,
    deadlineType: date?.deadlineType ?? "",
    remindType: date?.remindType ?? "",
    modified: Date.now(),
  };
  // 描述沿用行内格式，网址图片转成链接，本地图片保留说明和路径。
  if (description !== undefined) updated.note = description ? renderRichText(description, resolve) : "";
  // 写了图片就整体替换节点图片；没写则保留原图，免得只改文字时把图删掉
  if (sources.length) Object.assign(updated, imageFields(sources, await loadImages(sources)));
  const original = Object.fromEntries(Object.keys(updated).map((key) => [key, (node as Record<string, unknown>)[key]]));

  const saved = await submitAndRead(docId, id, version, memberId, { name: "update", updated: [{ updated, original, path }] });
  const found = findById(saved.nodes, id);
  const persisted = found && found.parentId === parentId && found.path.length === path.length
    && path.every((part, i) => found.path[i] === part) && matchesOutlineNode({ ...node, ...updated }, found.node);
  if (!persisted) throw new Error("未确认节点修改已持久化，请检查文档后再重试");
  return saved.version;
}

/** 删除一个节点及其全部子节点 */
export async function deleteNode(docId: string, target: string, memberId: string): Promise<{ version: number | undefined; removed: number }> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path, parentId, index } = findNode(nodes, target, docId);
  const subtreeIds = new Set<string>();
  walkNodes([node], ({ node: child }) => { subtreeIds.add(requireId(child, child === node ? "目标节点" : "要删除的子节点")); });
  const seen = new Set<string>();
  const retained = new Set<string>();
  walkNodes(nodes, ({ node: current }) => {
    // 回读核对要按 ID 确认其余节点都还在，所以整篇都需要 ID。
    const id = requireId(current, "文档中的节点", "无法核对删除结果，请在幕布网页里删除");
    if (!subtreeIds.has(id)) {
      retained.add(id);
      return;
    }
    if (seen.has(id)) throw new Error(`节点 ID ${id} 重复，无法安全删除节点`);
    seen.add(id);
  });

  const saved = await submitAndRead(docId, requireId(node), version, memberId, {
    name: "delete", deleted: [{ parentId, index, node, path }],
  });
  walkNodes(saved.nodes, ({ node: savedNode }) => {
    const id = requireId(savedNode, "回读的节点", "无法确认删除结果，请检查文档");
    retained.delete(id);
    if (subtreeIds.has(id)) throw new Error(`未确认节点已删除（回读仍有 ID ${id}），请检查文档后再重试`);
  });
  if (retained.size) throw new Error(`未确认节点已删除：回读缺少其他节点 ${[...retained].join("、")}，请检查文档`);
  const confirmedVersion = saved.version;
  if (confirmedVersion !== undefined && confirmedVersion <= version) {
    throw new Error(`未确认节点已删除（文档版本 ${confirmedVersion} 未更新），请检查文档后再重试`);
  }
  return { version: confirmedVersion, removed: subtreeIds.size };
}
