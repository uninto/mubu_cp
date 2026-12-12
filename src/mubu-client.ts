// 幕布内部接口（api2.mubu.com）：请求、鉴权、读文档、追加大纲节点
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { imageSize } from "./images.ts";
import { isTable, readTable, renderTable } from "./table.ts";
import {
  htmlToRich, htmlToText, IMAGE_HOST, plainText, indentNodeContent, singleTable, codeBlockText, nodeContentToMarkdown, splitImages, ROOT_TABLE,
  type MubuImage, type MubuNode, type OutlineItem,
} from "./markdown.ts";
import { escapeHtml, parseRichPrefix, randomId, renderRichText, taskDate, type MentionTarget, type RichPrefix } from "./rich.ts";

const API_BASE = "https://api2.mubu.com";
const REQUEST_TIMEOUT_MS = 15000;
// 仿照网页版：读请求并发、不间隔（网页加载时同时发出约 20 个）；写请求独占，按顺序提交。
const MAX_PARALLEL_READS = 6;
// 上传图片只换回新文件 ID，不改文档（实测并发 3 张均成功、ID 各不相同），与读请求一样并发。
const READ_PATHS = new Set(["/v3/api/user/info", "/v3/api/document/edit/get", "/v3/api/list/get",
  "/v3/api/list/search", "/v3/api/list/get_all_documents_page", "/v3/api/document/upload_img_base64"]);

// 幕布接口没有公开类型定义：以下类型只列出用到的字段（均按可缺失处理），仅做编译期约束，
// 运行时靠调用处的缺失检查和写后回读核对兜底

/** 列表接口里的文档或文件夹 */
export interface ListEntry {
  id: string;
  name?: string;
  updateTime?: number;
  /** 所在文件夹 ID，根目录为 "0" */
  folderId?: string;
  /** 非 0 表示加密；加密文件夹里的文档同样无法读写 */
  encrypted?: number;
}

export interface ListResult {
  folders?: ListEntry[];
  documents?: ListEntry[];
  /** 列文件夹时返回的所在路径（含该文件夹自身）；deleted 非 0 表示已删除（实测删除后为 2） */
  dir?: (ListEntry & { deleted?: number })[];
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

/** 写入请求已发出、但回读没能确认结果：可能已写入，不能直接重试 */
export class UnconfirmedWrite extends Error {}

// 原生 TimeoutError 也有数字 code，只有幕布明确拒绝的请求才能跳过回读。
class MubuRejection extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

// 同一 MCP 进程内，API 和幕布图片共用一个先进先出队列：读请求最多 MAX_PARALLEL_READS 个同时进行，
// 写请求等前面的请求读完响应体才发出，后面的请求再等它完成，写后回读能看到结果。
// 暂停期间仅允许已提交协同事件的确认回读，绝不延后重放写入。
const waiting: { write: boolean; start: () => void }[] = [];
let active = 0;
let writing = false;
let pauseUntil = 0;
let pauseReason = "";

function pauseRequests(response: Response, reason: string, code?: number): MubuRejection {
  const retry = response.headers.get("Retry-After")?.trim() ?? "";
  const now = Date.now();
  const until = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  // 并发响应只能延长暂停。Retry-After 为 0 不新增暂停，也不能解除其他请求的限流。
  const next = Number.isFinite(until) && until >= now ? until : now + 60_000;
  if (next > pauseUntil) {
    pauseUntil = next;
    pauseReason = reason;
  }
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
    if (denied || response.status === 429) {
      const reason = response.status === 429 ? "幕布限流" : "访问被拒绝，请检查登录状态和权限";
      const rejection = pauseRequests(response, `HTTP ${response.status}，${reason}`);
      // 即使响应体中断，已收到的拒绝状态依然有效。
      try {
        await response.text();
      } catch (error) {
        rejection.message += `（读取响应失败：${errorMessage(error)}）`;
        rejection.cause = error;
      }
      throw rejection;
    }
    if (response.status === 503 && response.headers.has("Retry-After")) {
      // 先暂停排队请求，仍解析业务码。仅凭 503 无法断定写入未生效。
      const pause = pauseRequests(response, "HTTP 503，服务暂不可用");
      try {
        return await consume(response);
      } catch (error) {
        if (error instanceof MubuRejection) throw error;
        throw new Error(`${pause.message}（${errorMessage(error)}）`, { cause: error });
      }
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
    // 实测加密文档或加密文件夹里的文档，读、改名、移动、复制都返回 2003 Password Empty!
    if (json.code === 2003) throw new MubuRejection(`${http}文档已加密（或在加密文件夹里），无法通过 MCP 读取或修改，请先在幕布网页里取消加密 (code=2003)`, json.code);
    // 5xx 只认明确的加密、登录失效码，不凭消息中的 auth 等字样断定写入被拒绝。
    if (resp.status >= 500 && json.code !== 2) throw new Error(`${http}API 错误 code=${json.code}: ${msg}`);
    // 实测登录失效返回 code=2（msg 为 Login Expired）；其他错误码按单词判断（驼峰先拆开，下划线算分隔），回显的 ID（如 docauth3）或 author 之类的词不算
    if (json.code === 2 || json.code !== 16 && /(?<![A-Za-z])(?:token|jwt|auth|login|unauthori[sz]ed)(?![a-z])|登录|鉴权|未授权/i.test(msg.replace(/([a-z])([A-Z])/g, "$1 $2"))) {
      throw pauseRequests(resp, `${http}鉴权失败 (code=${json.code}: ${msg})，请检查 MUBU_JWT_TOKEN`, json.code);
    }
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

/** afterWrite 仅用于协同提交成功或响应中断后的单次回读，普通读取遵守暂停期。 */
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
interface CreatedNode extends MubuNode {
  id: string;
  taskStatus: number;
  text: string;
  imageLayouts?: { count: number }[];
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
async function loadImages(sources: string[], validatedImages?: Map<string, LocalImage | ImageFile>): Promise<Map<string, ImageFile>> {
  const files = new Map<string, ImageFile>();
  const local = new Map<string, LocalImage>();
  // 建文档前已上传或核对过的图片直接复用，不再请求
  const unique = [...new Set(sources)].filter((src) => {
    const known = validatedImages?.get(src);
    if (known && "uri" in known) files.set(src, known);
    return !files.has(src);
  });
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
      if (!src.startsWith(IMAGE_HOST)) local.set(src, validatedImages?.get(src) as LocalImage | undefined ?? await readLocalImage(src));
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
  const uploads = await Promise.allSettled([...local].map(async ([src, { bytes, size }]) => {
    const data = await apiPost<{ fileId?: string } | null>("/v3/api/document/upload_img_base64", { data: bytes.toString("base64") });
    if (!data?.fileId) throw new Error(`幕布未返回图片地址，上传未确认：${src}`);
    return [src, { uri: data.fileId, ...size }] as const;
  }));
  for (const result of uploads) {
    if (result.status === "rejected") throw result.reason;
    files.set(...result.value);
  }
  return files;
}

const imageFields = (sources: string[], files: Map<string, ImageFile>) => {
  const images = sources.map((src) => ({ id: randomId(), ...files.get(src)! }));
  return { images, imageLayouts: [{ count: images.length }] };
};

const sameImages = (expected: MubuImage[], saved: MubuImage[]) =>
  Array.isArray(expected) && Array.isArray(saved) && expected.length === saved.length
  && expected.every((image, index) => typeof image?.uri === "string" && image.uri === saved[index]?.uri);

const asHtml = (value: string) => `<span>${escapeHtml(value).replace(/\r\n?/g, "\n")}</span>`;

/** 先分配 id、拆出开头标记，关联才能指向同一批新建的节点 */
interface PreparedNode {
  id: string;
  item: OutlineItem;
  prefix: RichPrefix;
  children: PreparedNode[];
}

/** 正文按格式语法转换；代码块正文原样写入 */
const richText = (item: OutlineItem) => item.rich === true && !item.code;

function prepareOutline(outline: OutlineItem[]) {
  const mentionTexts: string[] = [];
  const prepare = (items: OutlineItem[]): PreparedNode[] => {
    if (!Array.isArray(items)) throw new TypeError("大纲节点列表必须是数组");
    const nodes: PreparedNode[] = [];
    for (const item of items) {
      if (item == null) throw new TypeError("大纲节点不能为空");
      const prefix = richText(item) ? parseRichPrefix(item.text) : { text: item.text };
      // 表格和代码块只有描述可以包含关联。
      if (item.rich) {
        if (!item.table && !item.code && prefix.text.includes("[[")) mentionTexts.push(prefix.text);
        if (item.note?.includes("[[")) mentionTexts.push(item.note);
      }
      nodes.push({ id: randomId(), item, prefix, children: item.children == null ? [] : prepare(item.children) });
    }
    return nodes;
  };
  return { prepared: prepare(outline), mentionTexts };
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
      const target = label.trim();
      const id = target.match(CROSS_MENTION)?.[1];
      if (id && id !== docId && !docs.has(id) && !local().has(target)) ids.add(id);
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

function buildMentionResolver(docId: string, localIndex: ReturnType<typeof lazyLabelIndex>, external: ExternalDocs) {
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

/** 创建文档前检查初始正文，跨文档关联也先读目标文档核对，图片也先核对和上传，免得建了空文档才报错。 */
export async function validateNewOutline(outline: OutlineItem[]): Promise<{ images: Map<string, ImageFile>; docs: ExternalDocs }> {
  const { prepared, mentionTexts } = prepareOutline(outline);
  const docs: ExternalDocs = new Map();
  const resolve = await resolveMentions("", [], prepared, mentionTexts, docs);
  const sources = new Set<string>();
  const validateNode = ({ id, item, prefix, children }: PreparedNode) => {
    if (item.rich) {
      taskDate(prefix);
      if (!item.table && !item.code) renderRichText(prefix.text, label => resolve(label, id));
      if (item.note) renderRichText(item.note, resolve);
    }
    for (const src of item.images ?? []) sources.add(src);
    children.forEach(validateNode);
  };
  prepared.forEach(validateNode);
  // 上传后建文档失败只会留下没被引用的图片，不影响数据
  const images = sources.size ? await loadImages([...sources]) : new Map<string, ImageFile>();
  return { images, docs };
}

const sameTaskDate = (expected: MubuNode, saved: MubuNode) => (saved.deadline ?? 0) === (expected.deadline ?? 0)
  && (!expected.deadlineType || saved.deadlineType === expected.deadlineType)
  && (saved.remindAt ?? 0) === (expected.remindAt ?? 0) && (saved.remindType ?? "") === (expected.remindType ?? "");

export interface WriteResult {
  version: number | undefined;
  /** 其他节点正文有变化，回读无法判定修改来源。 */
  changedIds?: string[];
}

// 目标及其子树始终逐项核对，其他节点也不能缺失、错位或丢失内容。
function matchesOutline(expected: MubuNode[], saved: MubuNode[], check?: {
  removed?: MubuNode; targets?: Set<MubuNode>; changedIds?: string[];
}): boolean {
  let index = 0;
  for (const node of expected) {
    if (node === check?.removed) continue;
    const actual = saved[index++];
    if (!actual || actual.id !== node.id
      || (actual.note ?? "") !== (node.note ?? "")
      || (actual.taskStatus ?? 0) !== (node.taskStatus ?? 0)
      || (actual.heading ?? 0) !== (node.heading ?? 0) || (actual.emoji ?? "") !== (node.emoji ?? "")
      || !sameTaskDate(node, actual) || !sameImages(node.images ?? [], actual.images ?? [])) return false;
    const scope = check?.targets?.has(node) ? undefined : check;
    if (actual.text !== node.text) {
      if (!scope?.changedIds || !node.id || isTable(node.text) || isTable(actual.text) || !searchableText(actual)) return false;
      scope.changedIds.push(node.id);
    }
    if ((node.children?.length || actual.children?.length)
      && !matchesOutline(node.children ?? [], actual.children ?? [], scope)) return false;
  }
  return index === saved.length;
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

// 响应中断时服务端可能已落盘。三种协同事件都只回读确认，绝不自动重发。
async function submitAndRead(
  docId: string, id: string, version: number, memberId: string,
  event: { name: string; created?: { node: MubuNode }[] },
  verify: (nodes: MubuNode[], result: WriteResult, uncertain: boolean) => void,
): Promise<WriteResult> {
  let failure: string | undefined;
  let committed: number | undefined;
  try {
    const receipt = await apiPost<{ latestVersion?: number } | null>("/v3/api/colla/events",
      { memberId, type: "CHANGE", version, documentId: docId, events: [event] },
      { "x-reg-entrance": `https://mubu.com/app/edit/home/${docId}` });
    committed = receipt?.latestVersion;
  } catch (error) {
    if (error instanceof MubuRejection) throw error;
    failure = errorMessage(error);
  }
  let snapshot: MubuNode[] = [];
  try {
    const saved = await readDocument(docId, true);
    snapshot = outlineNodes(saved);
    // 实测协同回执给出 latestVersion。另一端可能已继续编辑，回读可以更新，不能更旧。
    const savedVersion = Number.isInteger(saved.baseVersion) ? saved.baseVersion : undefined;
    if (committed !== undefined && (!Number.isSafeInteger(committed) || committed <= version)) {
      throw new Error(`提交回执版本无效或未更新（原版本 ${version}）`);
    }
    if (savedVersion !== undefined && savedVersion < (committed ?? version)) {
      const baseline = committed === undefined ? `原版本 ${version}` : `提交版本 ${committed}`;
      throw new Error(`回读版本 ${savedVersion} 早于${baseline}`);
    }
    const uncertain = failure !== undefined;
    if (uncertain && savedVersion !== version + 1) {
      throw new Error(`提交中断且文档版本从 ${version} 变为 ${savedVersion ?? "未知"}，无法核实本次变更`);
    }
    // 单次协同事件之外还有版本变化时，单独报告其他节点的正文差异。
    const changedIds: string[] | undefined = savedVersion !== undefined && savedVersion > version + 1 ? [] : undefined;
    verify(snapshot, { version: savedVersion, changedIds }, uncertain);
    // 追加有本次生成的随机 ID。修改和删除即便状态吻合，也可能由另一位协作者完成。
    if (uncertain && !event.created) {
      throw new UnconfirmedWrite(`文档 ${docId} 提交结果未知（${failure}）。版本 ${savedVersion} 中节点 ${id} 的目标状态已达成，但无法确认本次提交，勿重试`);
    }
    return { version: savedVersion, ...(changedIds?.length && { changedIds }) };
  } catch (error) {
    if (error instanceof UnconfirmedWrite) throw error;
    const status = failure === undefined ? "已提交" : `结果未知（${failure}）`;
    let advice = "请先检查文档，确认未生效后再重试";
    if (event.created && snapshot.length) {
      // 只凭 ID 提醒防重，节点被移动或改写后仍不能确认整批成功。
      const missing = new Set<string>();
      walkNodes(event.created.map(entry => entry.node), ({ node }) => { if (node.id) missing.add(node.id); });
      const total = missing.size;
      walkNodes(snapshot, ({ node }) => { if (node.id) missing.delete(node.id); });
      if (missing.size < total) advice = `本次新增节点中 ${total - missing.size}/${total} 个 ID 已存在，请逐项核对，勿重复追加`;
    }
    throw new UnconfirmedWrite(`文档 ${docId} 变更${status}，节点 ${id} 回读未确认：${errorMessage(error)}。${advice}`, { cause: error });
  }
}

// 在文档末尾追加顶层节点，提交后回读确认已持久化。
export async function appendOutlineNodes(
  docId: string, outline: OutlineItem[], memberId: string, validatedImages?: Map<string, LocalImage | ImageFile>, knownDocs?: ExternalDocs,
  /** 刚建好的文档实测版本为 0、没有大纲，免读一次；不符时幕布按版本拒绝提交，不会写错 */
  fresh = false,
): Promise<WriteResult> {
  const { version, nodes } = fresh ? { version: 0, nodes: [] } : await loadOutline(docId);
  const { prepared, mentionTexts } = prepareOutline(outline);
  const resolve = await resolveMentions(docId, nodes, prepared, mentionTexts, new Map(knownDocs));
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

  const added = created.map(entry => entry.node);
  const ids = added.map(node => node.id).join("、");
  return submitAndRead(docId, ids, version, memberId, { name: "create", created }, (saved, { changedIds }) => {
    const check = changedIds && { targets: new Set(added), changedIds };
    if (!matchesOutline(nodes.concat(added), saved, check)) {
      throw new Error("回读的节点与提交内容不一致");
    }
  });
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
    if (node.children?.length) walkNodes(node.children, visit, [...nodePath, "children"], node.id ?? null);
  });
}

// 修改、删除事件按 id 提交，节点没有 id 时无法安全修改
function requireId(node: MubuNode, role = "目标节点", action = "无法安全修改，请在幕布网页里操作"): string {
  if (node.id) return node.id;
  const label = (plainText(node.text) ?? "").trim().replace(/\s+/g, " ");
  throw new Error(`${role}${label ? `「${label.length > 30 ? label.slice(0, 30) + "…" : label}」` : ""}没有 ID，${action}`);
}

function nodeTargetVariants({ node, path }: FoundNode, docId?: string, rich?: string): string[] {
  const depth = path.length / 2 - 1; // 路径由 ["nodes", 下标] 和每层的 ["children", 下标] 组成
  const content = nodeContentToMarkdown(node, docId, rich).trim();
  const table = isTable(node.text);
  const indented = indentNodeContent(content, depth, table);
  if (table) return depth === 0 ? [content, ROOT_TABLE + "\n\n" + content] : [content, indented];
  const marker = depth === 0 ? "## " : "- ";
  return [content, indented, (marker + indented).trimEnd()];
}

export const COPY_TARGET = "请开启 include_ids 重新读取，复制含末尾 ID 注释的完整正文（多行或表格需复制全部行，不含描述和子节点）";

/**
 * 定位唯一节点：id:XXXX 或带末尾 <!-- id:XXXX --> 的完整节点正文按 ID 找；
 * 否则按文字找，可以写纯文字，也可以照抄 get_doc 输出的带格式写法（含开头标记）
 */
export function findNode(nodes: MubuNode[], target: string, docId?: string): FoundNode {
  const wanted = target.trim();
  const explicitId = wanted.match(/^id:([\w-]+)$/)?.[1];
  const annotation = wanted.match(/(?:^|\s)<!-- id:([\w-]+) -->$/);
  const id = explicitId ?? annotation?.[1];
  const byId = id ? findById(nodes, id) : undefined;
  if (id && !byId) throw new Error(`找不到 ID 为 ${id} 的节点`);
  if (byId) {
    // 纯文字也可能恰好是 id:XXXX 或以 ID 注释结尾，不能因此选中另一个节点。
    let conflict = false;
    walkNodes(nodes, ({ node }) => {
      if (conflict || node === byId.node) return;
      const plain = searchableText(node);
      if (!plain?.startsWith(wanted)) return;
      conflict = plain === wanted || !!explicitId && plain.split(/[\r\n]/, 1)[0].trimEnd() === wanted;
    });
    if ((annotation || conflict) && isTable(byId.node.text) && searchableText(byId.node) === undefined) {
      throw new Error(`无法确定目标：表格 ${id} 无法解析，不能用警告文字核对正文，请在幕布网页确认并操作`);
    }
    if (annotation && !nodeTargetVariants(byId, docId).includes(wanted.slice(0, annotation.index).trimEnd())) {
      throw new Error(`无法确定目标：ID 为 ${id} 的节点与所给正文不一致。${COPY_TARGET}`);
    }
    if (conflict) throw new Error(`无法确定目标：ID 与另一节点的正文冲突。${COPY_TARGET}`);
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
  if (partial && hits.length) throw new Error(`无法确定目标：所给文字也是多行节点的开头。${COPY_TARGET}`);
  if (hits.length !== 1) {
    throw new Error(hits.length ? `「${wanted}」在文档里有 ${hits.length} 个同名节点，无法确定要改哪个。${COPY_TARGET}`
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

/**
 * 用新内容整体替换一个节点的文字、标题、图标、待办状态（语法同 markdown 写入）；
 * 没写的开头标记会被清除。note 支持同样的行内格式；不传则保留原描述，传空字符串则清空。
 */
export async function updateNode(docId: string, target: string, text: string, note: string | undefined, memberId: string): Promise<WriteResult> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path } = findNode(nodes, target, docId);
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

  const event = { name: "update", updated: [{ updated, original, path }] };
  return submitAndRead(docId, id, version, memberId, event, (saved, { changedIds }, uncertain) => {
    if (uncertain && matchesOutline([{ ...node, ...updated }], [node])) {
      throw new Error("提交前已是相同内容，无法确认本次修改是否生效");
    }
    Object.assign(node, updated);
    const check = changedIds && { targets: new Set([node]), changedIds };
    if (!matchesOutline(nodes, saved, check)) throw new Error("未确认节点修改，回读的大纲与预期不一致");
  });
}

/** 删除一个节点及其全部子节点 */
export async function deleteNode(docId: string, target: string, memberId: string): Promise<WriteResult & { removed: number }> {
  const { version, nodes } = await loadOutline(docId);
  const { node, path, parentId, index } = findNode(nodes, target, docId);
  const subtreeIds = new Set<string>();
  walkNodes([node], ({ node: child }) => { subtreeIds.add(requireId(child, child === node ? "目标节点" : "要删除的子节点")); });
  const seen = new Set<string>();
  walkNodes(nodes, ({ node: current }) => {
    // 回读核对要按 ID 确认其余节点都还在，所以整篇都需要 ID。
    const id = requireId(current, "文档中的节点", "无法核对删除结果，请在幕布网页里删除");
    if (seen.has(id) && subtreeIds.has(id)) throw new Error(`节点 ID ${id} 重复，无法安全删除节点`);
    seen.add(id);
  });

  const event = { name: "delete", deleted: [{ parentId, index, node, path }] };
  const result = await submitAndRead(docId, requireId(node), version, memberId, event, (saved, { version: savedVersion, changedIds }) => {
    if (!matchesOutline(nodes, saved, { removed: node, changedIds })) {
      // 只在回读不符时再定位缺失或误留的 ID。
      for (const id of subtreeIds) seen.delete(id);
      walkNodes(saved, ({ node: savedNode }) => {
        const id = requireId(savedNode, "回读的节点", "无法确认删除结果");
        seen.delete(id);
        if (subtreeIds.has(id)) throw new Error(`未确认节点已删除（回读仍有 ID ${id}）`);
      });
      if (seen.size) throw new Error(`未确认节点已删除：回读缺少其他节点 ${[...seen].join("、")}`);
      throw new Error("保留节点的内容或层级发生了变化");
    }
    if (savedVersion !== undefined && savedVersion <= version) throw new Error(`未确认节点已删除（文档版本 ${savedVersion} 未更新）`);
  });
  return { ...result, removed: subtreeIds.size };
}
