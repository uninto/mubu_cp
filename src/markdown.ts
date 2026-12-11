// 幕布大纲与 Markdown 的双向转换

/** 待写入幕布的大纲节点（纯文本，写入时再转成幕布的 HTML） */
export interface OutlineItem {
  text: string;
  note?: string;
  /** 为 true 时按 rich.ts 的格式语法转换，否则原样写入 */
  rich?: boolean;
  /** 要挂到节点上的图片：本地路径或幕布图片网址，写入时上传 */
  images?: string[];
  children?: OutlineItem[];
}

/** 幕布图片的 CDN，节点 images[].uri 接在后面 */
export const IMAGE_HOST = "https://document-image.imubu.com/";

// shortcut: 路径里不能有空格和右括号，需要时再支持 <路径> 写法
const IMAGE = /([ \t]*)!\[([^\]]*)\]\(([^)\s]+)\)/g;
// 本地路径（/ 或 ~ 开头）和幕布自己的图片能挂到节点上
const isAttachable = (src: string) => /^[/~]/.test(src) || src.startsWith(IMAGE_HOST);

/** 拆出能挂到节点上的图片；外部网址的图片（以及 attach 为 false 时的全部图片）转成链接 */
export function splitImages(value: string, attach = true): { text: string; images: string[] } {
  const images: string[] = [];
  // 挂到节点上的图片连同前面的空白一起去掉
  const text = value.replace(IMAGE, (_, space: string, alt: string, src: string) => {
    if (attach && isAttachable(src)) {
      images.push(src);
      return "";
    }
    return `${space}[${alt || "图片"}](${src})`;
  });
  return { text, images };
}

/** Markdown 写入的节点启用格式语法；代码块原样保留；描述里不能放图片，转成链接 */
export function richOutline(nodes: ParsedNode[]): OutlineItem[] {
  return nodes.map(({ text, note, children }) => {
    const rich = !/^[ \t]*(?:`{3,}|~{3,})/.test(text);
    const split = rich ? splitImages(text) : { text, images: [] };
    return {
      text: split.text,
      ...(note === undefined ? {} : { note: splitImages(note, false).text }),
      rich,
      ...(split.images.length ? { images: split.images } : {}),
      children: richOutline(children),
    };
  });
}

/** 幕布返回的大纲节点，只取渲染用到的字段 */
export interface MubuNode {
  id?: string;
  text?: string;
  note?: string;
  taskStatus?: number;
  heading?: number;
  emoji?: string;
  /** 待办日期（秒），deadlineType 为 date 时是当天 00:00 */
  deadline?: number;
  remindAt?: number;
  deadlineType?: string;
  remindType?: string;
  images?: MubuImage[];
  children?: MubuNode[];
}

/** 节点上的图片：uri 接在 IMAGE_HOST 后面，ow / oh 是原图宽高 */
export interface MubuImage {
  id: string;
  uri: string;
  ow: number;
  oh: number;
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

// 幕布 class -> 写入语法（rich.ts）的左右标记；一个 span 有多个 class 时按顺序由外向内包裹
const MARKS: Record<string, [string, string]> = {
  codespan: ["`", "`"],
  mask: ["[=", "=]"],
  bold: ["**", "**"],
  italic: ["*", "*"],
  strikethrough: ["~~", "~~"],
  underline: ["<u>", "</u>"],
  "highlight-yellow": ["==", "=="],
};

function marksFor(cls: string): [string, string] | undefined {
  const color = cls.match(/^text-color-(\w+)$/)?.[1];
  if (color) return [`{${color}}`, `{/${color}}`];
  const bg = cls.match(/^highlight-(\w+)$/)?.[1];
  if (bg && bg !== "yellow") return [`{bg-${bg}}`, `{/bg-${bg}}`];
  return MARKS[cls];
}

// 顶层片段：链接、span（可内嵌一层 span，如关联）、其他标签、文字
const TOP_LEVEL = /<a\b[^>]*>[\s\S]*?<\/a>|<span\b[^>]*>(?:<span\b[^>]*>[\s\S]*?<\/span>|[^<]|<(?!\/?span\b)[^>]*>)*<\/span>|<[^>]+>|[^<]+/g;

// 字面的格式符号（含不是标签的 #）加反斜杠，写回时 rich.ts 会还原
const escapeRich = (value: string) => value.replace(/[\\`*~=[{<#]/g, "\\$&");

/** 带格式的片段：marks 由外向内；纯字符串是不带格式的文字 */
type Piece = { marks: [string, string][]; body: string } | string;

/** 幕布节点 HTML -> 写入时用的格式语法，写进去什么就读回什么 */
export function htmlToRich(html: string | undefined, docId?: string): string {
  if (!html) return "";
  return joinPieces((html.match(TOP_LEVEL) ?? []).flatMap((part): Piece[] => {
    const classes = (part.match(/^<(?:a|span)\b[^>]*?\bclass="([^"]*)"/)?.[1] ?? "").split(/\s+/).filter(Boolean);
    // 标签开头的 # 不转义，写回时按幕布规则重新识别成标签
    let text = escapeRich(htmlToText(part));
    if (classes.includes("tag")) text = text.replace(/^\\#/, "#");
    if (part.startsWith("<a")) {
      const href = htmlToText(part.match(/\bhref="([^"]*)"/)?.[1] ?? "");
      return [href ? { marks: marksOf(classes), body: `[${text}](${href})` } : text];
    }
    if (classes.includes("node-mention")) {
      // 指向别的文档时带上文档 ID：[[文档ID#文字]]
      const target = part.match(/\bdata-doc="([^"]*)"/)?.[1];
      return [{ marks: marksOf(classes), body: target && docId && target !== docId ? `[[${target}#${text.trim()}]]` : `[[${text.trim()}]]` }];
    }
    if (!text) return [];
    // 代码放最内层：写入时代码内部不再解析格式
    classes.sort((a, b) => Number(a === "codespan") - Number(b === "codespan"));
    // 写入语法要求斜体星号内侧不是空白，所以含斜体时两侧空白移到所有标记外面（空白上的格式看不出来）
    const [, before, body, after] = classes.includes("italic") ? text.match(/^(\s*)([\s\S]*?)(\s*)$/)! : ["", "", text, ""];
    if (!body) return [text];
    return [before, { marks: marksOf(classes), body }, after];
  }));
}

// 不认识的 class（如 content-link、node-mention）不加标记
const marksOf = (classes: string[]) => classes.map(marksFor).filter((marks) => marks !== undefined);

/** 拼接片段：相邻片段共有的外层标记只写一对，免得读出 **甲****{red}乙{/red}** 这种写法 */
function joinPieces(pieces: Piece[]): string {
  let out = "";
  const open: [string, string][] = [];
  const closeTo = (depth: number) => { while (open.length > depth) out += open.pop()![1]; };
  for (const piece of pieces) {
    if (typeof piece === "string") {
      if (piece) { closeTo(0); out += piece; }
      continue;
    }
    // 粗体、斜体都用星号：两段里还有另一种星号格式时不合并，免得收尾连成 *** 写回时分不清
    const stars = new Set([...open, ...piece.marks].map(([left]) => left).filter((left) => left.startsWith("*")));
    let shared = 0;
    while (shared < open.length && shared < piece.marks.length && open[shared][0] === piece.marks[shared][0]
      && !(open[shared][0].startsWith("*") && stars.size > 1)) shared++;
    closeTo(shared);
    for (const marks of piece.marks.slice(shared)) { out += marks[0]; open.push(marks); }
    out += piece.body;
  }
  closeTo(0);
  return out;
}

interface MarkdownOptions {
  /** 用来区分跨文档关联；不传时所有关联都按 [[文字]] 输出 */
  docId?: string;
  /** 每个节点行尾附 <!-- id:XXXX -->，供修改、删除时按 ID 定位 */
  includeIds?: boolean;
}

function nodeToMarkdown(node: MubuNode, depth: number, options: MarkdownOptions): string {
  const { docId } = options;
  const indent = "  ".repeat(depth);
  const text = htmlToRich(node.text, docId).trim();
  const note = htmlToRich(node.note, docId).trim();
  // 开头标记与写入语法一致：{h1}-{h3} 标题、{emoji:X} 图标、taskStatus 1 = [ ] 待办, 2 = [x] 已完成、{due:} {remind:} 日期提醒
  const task = ({ 1: "[ ] ", 2: "[x] " } as Record<number, string>)[node.taskStatus ?? 0] ?? "";
  const heading = node.heading ? `{h${node.heading}} ` : "";
  const emoji = node.emoji ? `{emoji:${node.emoji}} ` : "";
  // 幕布只在待办上显示日期；按本机时区输出，写回时同样按本机时区解释
  const deadline = task && node.deadline ? new Date(node.deadline * 1000) : undefined;
  const due = deadline ? `{due:${deadline.toLocaleDateString("sv-SE")}${node.deadlineType === "datetime" ? ` ${deadline.toTimeString().slice(0, 5)}` : ""}} ` : "";
  const remind = due && node.remindAt && node.remindType ? `{remind:${node.remindType}} ` : "";

  // 多行文本的续行缩进到节点下，避免看起来像独立段落
  // 图片接在文字后面，写回时 splitImages 会把幕布图片重新挂到节点上
  const pictures = (node.images ?? []).map((image) => `![image](${IMAGE_HOST}${image.uri})`).join(" ");
  const body = [text, pictures].filter(Boolean).join(" ").split("\n").join(`\n${indent}  `);
  // 带 ID 时空节点也输出，才能按 ID 修改或删除它
  const id = options.includeIds && node.id ? `${body ? " " : ""}<!-- id:${node.id} -->` : "";
  let md = body || id ? `${indent}${depth === 0 ? "## " : "- "}${heading}${emoji}${task}${due}${remind}${body}${id}\n` : "";
  if (note) md += note.split("\n").map((line) => `${indent}  > ${line}\n`).join("");
  return md + (node.children ?? []).map((child) => nodeToMarkdown(child, depth + 1, options)).join("");
}

export function docToMarkdown(name: string | undefined, nodes: MubuNode[], options: MarkdownOptions = {}): string {
  return `# ${name || "Untitled"}\n\n` + nodes.map((node) => nodeToMarkdown(node, 0, options)).join("");
}

// --- Markdown -> 幕布大纲 ---

interface ParsedNode {
  text: string;
  /** 紧跟在节点下的 > 引用行，作为幕布描述（与 docToMarkdown 的输出对称） */
  note?: string;
  children: ParsedNode[];
}

const TABLE_ROW = /^\|.*\|[ \t]*$/;
const TABLE_SEPARATOR = /^\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/;
const tableCells = (row: string) => row.trim().slice(1, -1).split("|").map((cell) => cell.trim());

function indentationWidth(whitespace: string): number {
  let width = 0;
  for (const char of whitespace) {
    width += char === "\t" ? 4 - width % 4 : 1;
  }
  return width;
}

// 支持标题、列表、段落、代码块、引用（转描述）、表格（每行一个节点）；分隔线原样保留为文本
// shortcut: 不支持 HTML 块、脚注、setext 标题等，需要时换成完整的 Markdown 解析器
export function markdownToOutline(markdown: string): ParsedNode[] {
  const roots: ParsedNode[] = [];
  const headings: { level: number; node: ParsedNode }[] = [];
  const list: { indent: number; node: ParsedNode }[] = [];
  let paragraph: { parent: ParsedNode | ParsedNode[]; node: ParsedNode } | undefined;
  // 最近新建的节点；更深缩进的 > 行挂到它的描述上（标题的缩进记为 -1）
  let last: { indent: number; node: ParsedNode } | undefined;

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

    const quote = content.match(/^>[ \t]?(.*)$/s);
    if (quote && last && indent > last.indent) {
      last.node.note = last.node.note === undefined ? quote[1] : `${last.node.note}\n${quote[1]}`;
      paragraph = undefined;
      continue;
    }

    if (TABLE_ROW.test(content) && TABLE_SEPARATOR.test((lines[index + 2] ?? "").trim())) {
      const headers = tableCells(content);
      index += 2;
      while (index + 2 < lines.length && TABLE_ROW.test(lines[index + 2].trim())) {
        index += 2;
        const cells = tableCells(lines[index]);
        const text = cells.map((cell, column) => (headers[column] ? `${headers[column]}：${cell}` : cell)).join(" ｜ ");
        const node: ParsedNode = { text, children: [] };
        siblings.push(node);
        last = { indent, node };
      }
      paragraph = undefined;
      continue;
    }

    const heading = !listParent && indent < 4 && content.match(/^(#{1,6})(?:[ \t]+(.*)|$)/s);
    if (heading) {
      const level = heading[1].length;
      const title = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trimEnd();
      while (headings.length && headings.at(-1)!.level >= level) headings.pop();
      const node: ParsedNode = { text: title, children: [] };
      (headings.at(-1)?.node.children ?? roots).push(node);
      headings.push({ level, node });
      last = { indent: -1, node };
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
      last = { indent, node };
      paragraph = undefined;
    } else if (item) {
      const node: ParsedNode = { text: item[1], children: [] };
      siblings.push(node);
      list.push({ indent, node });
      last = { indent, node };
      paragraph = { parent: node, node };
    } else {
      // 前面没有可挂描述的节点时，引用当普通段落，去掉 >
      const text = quote ? quote[1] : listParent ? content : line;
      if (paragraph && (paragraph.parent === siblings || (listParent && paragraph.parent === listParent))) {
        paragraph.node.text += `\n${text}`;
      } else {
        const node: ParsedNode = { text, children: [] };
        siblings.push(node);
        last = { indent, node };
        paragraph = { parent: siblings, node };
      }
    }
  }

  return roots;
}
