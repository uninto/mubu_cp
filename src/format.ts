// 工具输出的格式化：控制返回给 AI 的上下文大小
import { htmlToText, type MubuNode } from "./markdown.ts";

// 按字符分页，尽量在换行处截断，并告诉 AI 如何继续读
export function pageText(text: string, offset: number, size: number): string {
  if (!Number.isInteger(offset) || offset < 0) throw new Error("offset 必须是非负整数");
  if (offset > 0 && offset >= text.length) throw new Error(`offset 超出文档长度（共 ${text.length} 字符）`);
  let end = Math.min(offset + size, text.length);
  if (end < text.length) {
    const lineEnd = text.lastIndexOf("\n", end - 1);
    if (lineEnd > offset) end = lineEnd + 1;
  }
  const page = text.slice(offset, end);
  return end < text.length ? `${page}\n…（已截断，共 ${text.length} 字符，用 offset=${end} 继续读取）` : page;
}

/** 搜索接口返回的单条结果，只取摘要用到的字段 */
export interface SearchHit {
  snippet?: string;
  nodes?: MubuNode[];
}

// 取命中词附近约 100 字作为搜索摘要
export function searchExcerpt(result: SearchHit, terms: string[]): string {
  const snippets = [result.snippet, ...(result.nodes ?? []).map((node) => htmlToText(node.text))]
    .filter((text): text is string => Boolean(text)).map((text) => text.replace(/\s+/g, " ").trim());
  for (const text of snippets) {
    const lower = text.toLowerCase();
    const matches = terms.map((term) => lower.indexOf(term)).filter((offset) => offset >= 0);
    if (matches.length) {
      const start = Math.max(0, Math.min(...matches) - 32);
      const end = start + 100;
      return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
    }
  }
  const fallback = snippets[0] ?? "";
  return fallback.length > 100 ? `${fallback.slice(0, 100)}…` : fallback;
}

// 列表只需要日期判断新旧，时分秒徒增上下文
export function formatDate(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleDateString("sv-SE") : "-";
}
