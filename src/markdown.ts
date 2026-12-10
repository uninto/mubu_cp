// 幕布大纲与 Markdown 的双向转换

/** 待写入幕布的大纲节点（纯文本，写入时再转成幕布的 HTML） */
export interface OutlineItem {
  text: string;
  note?: string;
  children?: OutlineItem[];
}

/** 幕布返回的大纲节点，只取渲染用到的字段 */
export interface MubuNode {
  text?: string;
  note?: string;
  taskStatus?: number;
  children?: MubuNode[];
}

// --- 幕布大纲 -> Markdown ---

const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function htmlToText(html: string | undefined): string {
  if (!html) return "";
  return html
    // 幕布公式：LaTeX 以 URL 编码存在 data-raw，可见内容只是零宽空格
    .replace(/<span[^>]*\bformula\b[^>]*\bdata-raw="([^"]*)"[^>]*>.*?<\/span>/gi, (_, raw: string) => {
      try {
        return `$${decodeURIComponent(raw)}$`;
      } catch {
        return `$${raw}$`;
      }
    })
    .replace(/​/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(nbsp|lt|gt|amp|quot|apos));/gi, (match, dec?: string, hex?: string, name?: string) => {
      if (name) return ENTITIES[name.toLowerCase()];
      const code = dec ? Number(dec) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
}

function nodeToMarkdown(node: MubuNode, depth = 0): string {
  const indent = "  ".repeat(depth);
  const text = htmlToText(node.text).trim();
  const note = htmlToText(node.note).trim();
  // taskStatus: 1 = 待办, 2 = 已完成
  const task = ({ 1: "[ ] ", 2: "[x] " } as Record<number, string>)[node.taskStatus ?? 0] ?? "";

  // 多行文本的续行缩进到节点下，避免看起来像独立段落
  const body = text.split("\n").join(`\n${indent}  `);
  let md = text ? `${indent}${depth === 0 ? "## " : "- "}${task}${body}\n` : "";
  if (note) md += note.split("\n").map((line) => `${indent}  > ${line}\n`).join("");
  return md + (node.children ?? []).map((child) => nodeToMarkdown(child, depth + 1)).join("");
}

export function docToMarkdown(name: string | undefined, nodes: MubuNode[]): string {
  return `# ${name || "Untitled"}\n\n` + nodes.map((node) => nodeToMarkdown(node)).join("");
}

// --- Markdown -> 幕布大纲 ---

interface ParsedNode {
  text: string;
  children: ParsedNode[];
}

function indentationWidth(whitespace: string): number {
  let width = 0;
  for (const char of whitespace) {
    width += char === "\t" ? 4 - width % 4 : 1;
  }
  return width;
}

// shortcut: parses outline blocks only, use a Markdown parser if more syntax is needed.
export function markdownToOutline(markdown: string): ParsedNode[] {
  const roots: ParsedNode[] = [];
  const headings: { level: number; node: ParsedNode }[] = [];
  const list: { indent: number; node: ParsedNode }[] = [];
  let paragraph: { parent: ParsedNode | ParsedNode[]; node: ParsedNode } | undefined;

  // Retain the original separators in fenced code, including CRLF.
  const lines = markdown.split(/(\r\n?|\n)/);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index];
    if (!line.trim()) {
      paragraph = undefined;
      continue;
    }

    const content = line.replace(/^[ \t]*/, "");
    const indent = indentationWidth(line.slice(0, line.length - content.length));
    while (list.length && list.at(-1)!.indent >= indent) list.pop();
    const listParent = list.at(-1)?.node;
    const siblings = listParent?.children ?? headings.at(-1)?.node.children ?? roots;
    const heading = !listParent && indent < 4 && content.match(/^(#{1,6})(?:[ \t]+(.*)|$)/s);
    if (heading) {
      const level = heading[1].length;
      const title = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trimEnd();
      while (headings.length && headings.at(-1)!.level >= level) headings.pop();
      const node: ParsedNode = { text: title, children: [] };
      (headings.at(-1)?.node.children ?? roots).push(node);
      headings.push({ level, node });
      paragraph = undefined;
      continue;
    }

    const thematicBreak = /^(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,})[ \t]*$/.test(content);
    const item = !thematicBreak && content.match(/^(?:[-+*]|\d+[.)])[ \t]+(.*)/s);
    const fence = (item ? item[1] : content).match(/^(`{3,})[^`]*$|^(~{3,})/);
    if (fence) {
      const marker = fence[1] ?? fence[2];
      const closing = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
      let code = item ? item[1] : line;
      while (index + 2 < lines.length) {
        code += lines[index + 1] + lines[index + 2];
        index += 2;
        if (closing.test(lines[index])) break;
      }
      const node: ParsedNode = { text: code, children: [] };
      siblings.push(node);
      if (item) list.push({ indent, node });
      paragraph = undefined;
    } else if (item) {
      const node: ParsedNode = { text: item[1], children: [] };
      siblings.push(node);
      list.push({ indent, node });
      paragraph = { parent: node, node };
    } else {
      const text = listParent ? content : line;
      if (paragraph && (paragraph.parent === siblings || (listParent && paragraph.parent === listParent))) {
        paragraph.node.text += `\n${text}`;
      } else {
        const node: ParsedNode = { text, children: [] };
        siblings.push(node);
        paragraph = { parent: siblings, node };
      }
    }
  }

  return roots;
}
