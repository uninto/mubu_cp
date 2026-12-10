// 幕布内部接口（api2.mubu.com）：请求、鉴权、读文档、追加大纲节点
import { randomBytes } from "node:crypto";
import type { OutlineItem } from "./markdown.ts";

const API_BASE = "https://api2.mubu.com";
const REQUEST_TIMEOUT_MS = 15000;

// shortcut: 幕布接口无公开类型定义，返回值按 any 处理，调用处按需取字段
export async function apiPost(path: string, body: object = {}, headers: Record<string, string> = {}): Promise<any> {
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
  memberIdPromise ??= apiPost("/v3/api/user/info", { enhance: true }).then((account) => {
    if (!account?.id) throw new Error("幕布账号接口未返回用户 ID，无法提交新增节点");
    return String(account.id);
  }).catch((error: unknown) => {
    memberIdPromise = undefined;
    throw error;
  });
  return memberIdPromise;
}

export function readDocument(docId: string) {
  return apiPost("/v3/api/document/edit/get", { docId, password: "", isFromDocDir: true });
}

export function parseDefinition(definition: unknown) {
  return typeof definition === "string" ? JSON.parse(definition) : definition;
}

/** 提交给幕布协同接口的节点 */
interface CreatedNode {
  id: string;
  taskStatus: number;
  text: string;
  note?: string;
  modified: number;
  children: CreatedNode[];
}

function createOutlineNode({ text, note, children = [] }: OutlineItem): CreatedNode {
  const asHtml = (value: string) => `<span>${value.replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r\n?|\n/g, "<br>")}</span>`;
  const node: CreatedNode = {
    id: randomBytes(8).toString("base64url").slice(0, 10),
    taskStatus: 0,
    text: asHtml(text),
    modified: Date.now(),
    children: children.map(createOutlineNode),
  };
  if (note) node.note = asHtml(note);
  return node;
}

function matchesOutlineNode(expected: CreatedNode, saved: any): boolean {
  return saved?.id === expected.id && saved.text === expected.text
    && (!expected.note || saved.note === expected.note)
    && (saved.children?.length ?? 0) === expected.children.length
    && expected.children.every((child, index) => matchesOutlineNode(child, saved.children[index]));
}

// 在文档末尾追加顶层节点，提交后回读确认已持久化，返回最新版本号
export async function appendOutlineNodes(docId: string, outline: OutlineItem[], memberId: string): Promise<number> {
  const document = await readDocument(docId);
  const definition = parseDefinition(document.definition);
  const version = document.baseVersion;
  const nodes = definition?.nodes ?? (version === 0 ? [] : undefined);
  if (!Number.isInteger(version) || !Array.isArray(nodes)) {
    throw new Error("幕布未返回有效的大纲或版本，无法安全追加节点");
  }
  const created = outline.map((item, offset) => {
    const index = nodes.length + offset;
    return { index, parentId: null, node: createOutlineNode(item), path: ["nodes", index] };
  });

  await apiPost("/v3/api/colla/events", {
    memberId,
    type: "CHANGE",
    version,
    documentId: docId,
    events: [{ name: "create", created }],
  }, { "x-reg-entrance": `https://mubu.com/app/edit/home/${docId}` });

  const saved = await readDocument(docId);
  const savedDefinition = parseDefinition(saved.definition);
  const createdIds = new Set(created.map(({ node }) => node.id));
  const savedNodes = (savedDefinition?.nodes ?? []).filter((node: { id: string }) => createdIds.has(node.id));
  if (savedNodes.length !== created.length || created.some(({ node }, index) => !matchesOutlineNode(node, savedNodes[index]))) {
    throw new Error("未确认新增节点已持久化，请检查文档后再重试");
  }
  return saved.baseVersion;
}
