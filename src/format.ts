// 工具输出的格式化：控制返回给 AI 的上下文大小
import { plainText, type MubuNode } from "./markdown.ts";

function splitsSurrogatePair(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

// 按字符分页，尽量在换行处截断，并告诉 AI 如何继续读
export function pageText(text: string, offset: number, size: number): string {
  if (!Number.isInteger(offset) || offset < 0) throw new Error("offset 必须是非负整数");
  if (offset > 0 && offset >= text.length) throw new Error(`offset 超出文档长度（共 ${text.length} 字符）`);
  if (splitsSurrogatePair(text, offset)) throw new Error("offset 位于 Unicode 字符中间，请使用上一页返回的 offset");
  let end = Math.min(offset + size, text.length);
  if (end < text.length) {
    const lineEnd = text.lastIndexOf("\n", end - 1);
    if (lineEnd > offset) end = lineEnd + 1;
    // 页大小只有一个码元时仍读完整字符，确保续读能前进。
    if (splitsSurrogatePair(text, end)) end += end - offset === 1 ? 1 : -1;
  }
  const page = text.slice(offset, end);
  return end < text.length ? `${page}\n…（已截断，共 ${text.length} 字符，用 offset=${end} 继续读取）` : page;
}

/** 搜索接口返回的单条结果，只取摘要用到的字段 */
interface SearchHit {
  snippet?: string;
  nodes?: MubuNode[];
}

// 取命中词附近约 100 字作为搜索摘要
export function searchExcerpt(result: SearchHit, terms: string[]): string {
  const snippets = [result.snippet, ...(result.nodes ?? []).map((node) => plainText(node.text))]
    .filter((text): text is string => Boolean(text)).map((text) => text.replace(/\s+/g, " ").trim());
  // 在原文上按 Unicode 忽略大小写，先转小写会改变 İ 等字符的长度。
  const patterns = terms.map(term => {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lower = literal.toLowerCase();
    return new RegExp(lower.length === literal.length ? literal : literal + "|" + lower, "iu");
  });
  let text = snippets[0] ?? "";
  let start = 0;
  for (const snippet of snippets) {
    const matches = patterns.map(pattern => snippet.search(pattern)).filter(offset => offset >= 0);
    if (!matches.length) continue;
    text = snippet;
    start = Math.max(0, Math.min(...matches) - 32);
    break;
  }
  let end = start + 100;
  if (splitsSurrogatePair(text, start)) start--;
  if (splitsSurrogatePair(text, end)) end++;
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

// 列表只需要日期判断新旧，时分秒徒增上下文
export function formatDate(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleDateString("sv-SE") : "-";
}
