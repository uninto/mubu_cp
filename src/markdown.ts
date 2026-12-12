// 幕布大纲与 Markdown 的双向转换
import { formulaEnd, inlineCodeSpans, inlineLinkDestination, LINK_AFTER_BANG, parseRichPrefix, tagBoundary, unescapeMarkdown } from "./rich.ts";
import { isTable, readTable, TableError } from "./table.ts";

/** 待写入幕布的大纲节点（纯文本，写入时再转成幕布的 HTML） */
export interface OutlineItem {
  text: string;
  table?: string[][];
  note?: string;
  /** 为 true 时按 rich.ts 的格式语法转换，否则原样写入 */
  rich?: boolean;
  /** 代码块正文：文字原样写入，描述仍按 rich 转换 */
  code?: true;
  /** 要挂到节点上的图片：本地路径或幕布图片网址，写入时上传 */
  images?: string[];
  children?: OutlineItem[];
}

/** 幕布图片的 CDN，节点 images[].uri 接在后面 */
export const IMAGE_HOST = "https://document-image.imubu.com/";

const IMAGE_LABEL = /^!\[((?:\\.|[^\]\\])*)\]\(/;

// 每个左括号配对的右括号位置，未闭合为 -1；跳过转义，不跨换行。一次扫描，长行也是线性时间
function matchPairs(value: string, open: string, close: string): Int32Array {
  const pairs = new Int32Array(value.length).fill(-1);
  const stack: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === "\\" && value[index + 1] !== "\n") index++;
    else if (char === "\n") stack.length = 0;
    else if (char === open) stack.push(index);
    else if (char === close && stack.length) pairs[stack.pop()!] = index;
  }
  return pairs;
}
const isLocalImage = (src: string) => /^(?:\/(?!\/)|~\/)/.test(src);
// 图片说明是字面文字，复制到外链时不能让反引号与原图片里的反引号配对。
const escapeLinkLabel = (label: string) => label.replace(/\\.|[`\[\]]/g, token => token.length === 1 ? "\\" + token : token);

// 调用处按源文位置递增查询，只处理最外层的标记，跳过网址、关联和代码中的示例。
function inlineRangeCursor(value: string) {
  const links: { start: number; end: number }[] = [];
  const codes = inlineCodeSpans(value, links);
  let link = 0;
  let code = 0;
  return (position: number) => {
    while (link < links.length && links[link].end <= position) link++;
    while (code < codes.length && codes[code].end <= position) code++;
    if (codes[code]?.start <= position) return codes[code];
    if (links[link]?.start <= position) return links[link];
  };
}

interface InlineImage {
  start: number;
  end: number;
  alt: string;
  href: string;
}

/** 只扫描原文，避免链接文字与移出的图片说明中的反引号重新配对。 */
export function splitImages(value: string, attach = true): { text: string; images: string[] } {
  const images: string[] = [];
  if (!value.includes("![")) return { text: value, images };
  const rangeAt = inlineRangeCursor(value);
  const marker = /\\[!-/:-@[-\x60{-~]|!?\[|\]/g;
  // 尚未闭合的方括号，按嵌套层次记录各自包住的图片。
  const labels: { start: number; images: InlineImage[]; brackets: number[] }[] = [];
  let text = "";
  let offset = 0;
  let brackets: Int32Array | undefined;
  let parens: Int32Array | undefined;

  function emit({ start, end, alt, href }: InlineImage, linked: boolean) {
    let space = " ";
    if (!linked) {
      let left = start;
      while (left > offset && (value[left - 1] === " " || value[left - 1] === "\t")) left--;
      space = value.slice(left, start);
      text += value.slice(offset, left);
      offset = end;
    }
    if (attach && (isLocalImage(href) || href.startsWith(IMAGE_HOST))) {
      images.push(unescapeMarkdown(href));
    } else if (!attach && isLocalImage(href)) {
      text += space + escapeRich(unescapeMarkdown(alt || "图片")) + "（" + escapeRich(unescapeMarkdown(href)) + "）";
    } else {
      text += space + "[" + (escapeLinkLabel(alt) || "图片") + "](" + href + ")";
    }
  }

  // 未闭合或不是链接的方括号里的图片按普通图片处理。
  function flushLabels() {
    for (const label of labels) for (const image of label.images) emit(image, false);
    labels.length = 0;
  }

  // 只有见到有效的外链结尾，才把说明拼成链接文字；链接里不能再有链接，外层方括号都成为普通文字。
  function closeLabel(close: number) {
    const label = labels.pop();
    if (!label) return;
    const link = label.images.length && value[close + 1] === "(" ? inlineLinkDestination(value, close + 2) : undefined;
    if (!link) {
      // 外链写法无法识别时不能只上传图片而丢掉链接。
      if (label.images.length && value[close + 1] === "(") throw new Error(`无法识别图片外层的链接：${value.slice(label.start, close + 2)}…，请写成 [文字](https://…)，不支持链接标题`);
      const parent = labels[labels.length - 1];
      if (parent) {
        parent.images.push(...label.images);
        parent.brackets.push(label.start, ...label.brackets);
      } else for (const image of label.images) emit(image, false);
      return;
    }
    const outer = labels.splice(0);
    for (const { images } of outer) for (const image of images) emit(image, false);
    // 渲染器的链接文字不认嵌套方括号，内层成对的左方括号也要转义。
    const parts = [
      ...label.images.map(image => ({ start: image.start, end: image.end, text: escapeLinkLabel(image.alt) })),
      ...label.brackets.map(start => ({ start, end: start + 1, text: "\\[" })),
    ].sort((a, b) => a.start - b.start);
    let cursor = label.start + 1;
    let linkText = "";
    for (const part of parts) {
      linkText += value.slice(cursor, part.start) + part.text;
      cursor = part.end;
    }
    linkText += value.slice(cursor, close);
    linkText = linkText.replace(/\\.|]/g, part => part === "]" ? "\\]" : part);
    text += `${value.slice(offset, label.start)}[${linkText.trim() ? linkText : "图片"}](${link.href})`;
    offset = marker.lastIndex = link.end;
    for (const image of label.images) emit(image, true);
  }

  for (let match; (match = marker.exec(value));) {
    const { 0: token, index: start } = match;
    const range = rangeAt(start);
    if (range) {
      marker.lastIndex = range.end;
      if ("text" in range || value.startsWith("{formula:", range.start)) continue;
      if (token !== "![") {
        flushLabels();
        continue;
      }
      const label = value.slice(start, range.end).match(IMAGE_LABEL);
      if (!label) continue;
      const image = { start, end: range.end, alt: label[1], href: value.slice(start + label[0].length, range.end - 1) };
      if (labels.length) labels[labels.length - 1].images.push(image);
      else emit(image, false);
    } else if (token === "![" && attach) {
      // 路径含空格的本地图片不是合法写法，会被当成文字写入；要上传时明确报错，不悄悄降级。说明和路径里允许成对的括号
      brackets ??= matchPairs(value, "[", "]");
      parens ??= matchPairs(value, "(", ")");
      const close = brackets[start + 1];
      const end = close >= 0 && value[close + 1] === "(" ? parens[close + 1] : -1;
      const path = end >= 0 ? value.slice(close + 2, end) : "";
      if (isLocalImage(path) && /\s/.test(path)) {
        const titled = /^(\S+)\s+(?:"[^"\n]*"|'[^'\n]*')$/.exec(path);
        if (titled) throw new Error(`本地图片不支持链接标题：${path}。请去掉标题，写成 ![说明](${titled[1]})`);
        throw new Error(`本地图片路径含空格，无法上传：${path}。请把文件改成不含空格的名字后再写入`);
      }
    } else if (token === "[") {
      labels.push({ start, images: [], brackets: [] });
    } else if (token === "]") {
      closeLabel(start);
    }
  }
  flushLabels();
  return { text: text + value.slice(offset), images };
}

const FENCED_CODE = /^(`{3,})[^`\r\n]*(?:\r\n?|\n|$)|^(~{3,})/;

// 多行行内代码也可能使用三个以上反引号。独占一行的结束围栏优先，防止解析代码里的附件。
function inlineCodeEnding(lines: string[], start: number, marker: string, prefix: string): boolean {
  let found = false;
  let width = 0;
  for (let i = start; i < lines.length; i += 2) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith(marker) && /^`+$/.test(trimmed)) return false;
    if (!line.startsWith(prefix)) break;
    if (found) continue;
    for (const run of line.matchAll(/`+/g)) {
      if (run[0] === marker) {
        // 只接受 joinPieces 导出的宽度，避免把未闭合围栏中的示例当成行内代码。
        if (width + 1 !== marker.length || !/\S/.test(line.slice(0, run.index))) return false;
        found = true;
        break;
      }
      width = Math.max(width, run[0].length);
    }
  }
  return found;
}

/** Markdown 写入的节点启用格式语法；代码块（幕布没有代码块节点）写成纯文本 */
export function richOutline(nodes: ParsedNode[]): OutlineItem[] {
  return nodes.map(({ text, note, children, code, table, images }) => {
    const split = code || table ? { text, images: images ?? [] } : splitImages(text);
    return {
      text: split.text,
      ...(table && { table }),
      ...(note === undefined ? {} : { note: splitImages(note, false).text }),
      rich: true,
      ...(code && { code }),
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

// 普通文字和单个无样式 span 无需解析标签或实体。
function simpleText(html: string) {
  const text = html.startsWith("<span>") && html.endsWith("</span>") ? html.slice(6, -7) : html;
  return /[<&\u200b]/.test(text) ? undefined : text;
}

/** 纯文本；无法转换的表格没有可用正文，返回 undefined（读取时只显示警告） */
export function plainText(html: string | undefined): string | undefined {
  try {
    return htmlToText(html);
  } catch (error) {
    if (error instanceof TableError) return;
    throw error;
  }
}

export function htmlToText(html: string | undefined): string {
  if (!html) return "";
  const text = simpleText(html);
  if (text !== undefined) return text;
  const rows = readTable(html);
  if (rows) return rows.map(row => row.join("\t")).join("\n");
  return html
    // 幕布公式：LaTeX 以 URL 编码存在 data-raw，可见内容只是零宽空格
    .replace(/<span\b(?=[^>]*\bclass="[^"]*\bformula\b)[^>]*\bdata-raw="([^"]*)"[^>]*>.*?<\/span>/gi, (_, raw: string) => {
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
type Piece = { marks: [string, string][]; body: string; code?: true; tag?: boolean } | string;

function markdownUrl(href: string): string {
  // 链接写法不能直接包含空白。
  href = href.replace(/\s/g, encodeURIComponent);
  const destination = inlineLinkDestination(href + ")", 0);
  return href.includes("\\") || destination?.end !== href.length + 1 ? href.replace(/[\\()]/g, "\\$&") : href;
}

const FORMULA_SPAN = /(<span\b(?=[^>]*\bclass="[^"]*\bformula\b)[^>]*>[\s\S]*?<\/span>)/i;

// 公式写成 {formula:LaTeX}，写回时还原成幕布公式；花括号不配对的无法写回，读出时明确标出，不悄悄降级成文字
function formulaRich(span: string): string {
  const raw = span.match(/\bdata-raw="([^"]*)"/)?.[1] ?? "";
  let latex = raw;
  try { latex = decodeURIComponent(raw); } catch { /* 编码损坏时保留原值 */ }
  const body = `{formula:${latex}}`;
  return formulaEnd(body, 9) === body.length - 1 ? body : escapeRich(`⚠ 公式花括号不配对，无法写回，请在幕布网页修改：${latex}`);
}

/** 幕布节点 HTML -> 写入时用的格式语法，写进去什么就读回什么 */
export function htmlToRich(html: string | undefined, docId?: string): string {
  if (!html) return "";
  const text = simpleText(html);
  if (text !== undefined) return escapeRich(text);
  const rows = readTable(html);
  if (rows) return tableMarkdown(rows);
  const paragraphs = html.replace(/<\/p>\s*<p\b[^>]*>/gi, "\n");
  return joinPieces((paragraphs.match(TOP_LEVEL) ?? []).flatMap((part): Piece[] => {
    const classes = (part.match(/^<(?:a|span)\b[^>]*?\bclass="([^"]*)"/)?.[1] ?? "").split(/\s+/).filter(Boolean);
    if (classes.includes("formula")) return [{ marks: marksOf(classes), body: formulaRich(part) }];
    const plain = htmlToText(part);
    if (!plain) return [];
    if (classes.includes("codespan")) {
      return [{ marks: marksOf(classes), body: plain, code: true }];
    }
    // 标签开头的 # 不转义，写回时按幕布规则重新识别成标签；嵌在 span 里的公式同样写成 {formula:}
    let text = part.startsWith("<span") && /^<span\b[^>]*>[\s\S]*<span\b[^>]*\bclass="[^"]*\bformula\b/.test(part)
      ? part.replace(/^<span\b[^>]*>|<\/span>$/g, "").split(FORMULA_SPAN)
        .map((segment, index) => index % 2 ? formulaRich(segment) : escapeRich(htmlToText(segment))).join("")
      : escapeRich(plain);
    const tag = classes.includes("tag");
    if (tag) text = text.replace(/^\\#/, "#");
    if (part.startsWith("<a")) {
      // 浏览器会忽略地址两端的 ASCII 空白和控制字符，以及内部的换行、制表符。
      const href = htmlToText(part.match(/\bhref="([^"]*)"/)?.[1] ?? "")
        .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\r\n]/g, "");
      if (!href) return [text];
      const url = markdownUrl(href);
      return [{ marks: marksOf(classes), body: `[${text.replaceAll("]", "\\]")}](${url})` }];
    }
    if (classes.includes("node-mention")) {
      // 指向别的文档时带上文档 ID：[[文档ID#文字]]
      const target = part.match(/\bdata-doc="([^"]*)"/)?.[1];
      const label = text.trim().replaceAll("]", "\\]");
      return [{ marks: marksOf(classes), body: target && docId && target !== docId ? `[[${target}#${label}]]` : `[[${label}]]` }];
    }
    // 写入语法要求斜体星号内侧不是空白，所以含斜体时两侧空白移到所有标记外面（空白上的格式看不出来）
    const [, before, body, after] = classes.includes("italic") ? text.match(/^(\s*)([\s\S]*?)(\s*)$/)! : ["", "", text, ""];
    if (!body) return [text];
    return [before, { marks: marksOf(classes), body, tag }, after];
  }));
}

// 不认识的 class（如 content-link、node-mention）不加标记
// 幕布里可能存着重复的 class（如 bold italic italic），同一格式只写一层
const marksOf = (classes: string[]) => [...new Set(classes)].map(marksFor).filter((marks) => marks !== undefined);

/** 行内代码的写入语法：围栏比正文里最长的反引号串多一个，必要时两侧补空格 */
function inlineCodeMarkdown(body: string): string {
  const width = [...body.matchAll(/`+/g)].reduce((max, match) => Math.max(max, match[0].length + 1), 1);
  const fence = "`".repeat(width);
  const pad = /^`|`$/.test(body) || (body.startsWith(" ") && body.endsWith(" ") && /[^ ]/.test(body)) ? " " : "";
  return fence + pad + body + pad + fence;
}

/** 拼接片段：相邻片段共有的外层标记只写一对，免得读出 **甲****{red}乙{/red}** 这种写法 */
function joinPieces(pieces: Piece[]): string {
  const merged: Piece[] = [];
  for (const piece of pieces) {
    if (piece === "") continue;
    const previous = merged.at(-1);
    if (typeof piece !== "string" && piece.code && previous && typeof previous !== "string" && previous.code
      && piece.marks.length === previous.marks.length
      && piece.marks.every(([mark], index) => mark === previous.marks[index][0])) {
      previous.body += piece.body;
    } else {
      merged.push(piece);
    }
  }
  let out = "";
  let previousTag = false;
  const open: [string, string][] = [];
  const closeTo = (depth: number) => { while (open.length > depth) out += open.pop()![1]; };
  const add = (next: string) => { out += (next.startsWith("[") && out.endsWith("!") ? LINK_AFTER_BANG : "") + next; };
  for (const part of merged) {
    const piece: Exclude<Piece, string> = typeof part === "string" ? { marks: [], body: part } : part;
    // 粗体、斜体都用星号：两段里还有另一种星号格式时不合并，免得收尾连成 *** 写回时分不清
    const stars = new Set([...open, ...piece.marks].map(([left]) => left).filter((left) => left.startsWith("*")));
    let shared = 0;
    while (shared < open.length && shared < piece.marks.length && open[shared][0] === piece.marks[shared][0]
      && !(open[shared][0].startsWith("*") && stars.size > 1)) shared++;
    if (out && shared === open.length && shared === piece.marks.length && (previousTag || piece.tag)) {
      out += tagBoundary(out.at(-1)!, piece.code ? "`" : unescapeMarkdown(piece.body)[0], previousTag, piece.tag === true);
    }
    closeTo(shared);
    for (const marks of piece.marks.slice(shared)) { add(marks[0]); open.push(marks); }
    add(piece.code ? inlineCodeMarkdown(piece.body) : piece.body);
    previousTag = piece.tag === true;
  }
  closeTo(0);
  return out;
}

interface MarkdownOptions {
  /** 用来区分跨文档关联；不传时所有关联都按 [[文字]] 输出 */
  docId?: string;
  /** 在完整节点正文末尾附 <!-- id:XXXX -->，按 ID 定位可复制整段正文，多行或表格需全部复制，不含描述和子节点。 */
  includeIds?: boolean;
}

/** 节点自己的显示内容，供读取与按文字定位共用 */
export function nodeContentToMarkdown(node: MubuNode, docId?: string, text = htmlToRich(node.text, docId).trim()): string {
  // 开头标记与写入语法一致：{h1}-{h3} 标题、{emoji:X} 图标、taskStatus 1 = [ ] 待办, 2 = [x] 已完成、{due:} {remind:} 日期提醒
  const task = ({ 1: "[ ] ", 2: "[x] " } as Record<number, string>)[node.taskStatus ?? 0] ?? "";
  // 写入语法只有 {h1}-{h3}；旧数据里的其他级别不输出，写回才不会变成字面文字
  const heading = node.heading && node.heading <= 3 ? `{h${node.heading}} ` : "";
  const emoji = node.emoji ? `{emoji:${node.emoji}} ` : "";
  // 幕布只在待办上显示日期；按本机时区输出，写回时同样按本机时区解释
  const deadline = task && node.deadline ? new Date(node.deadline * 1000) : undefined;
  const date = deadline && [
    String(deadline.getFullYear()).padStart(4, "0"),
    String(deadline.getMonth() + 1).padStart(2, "0"),
    String(deadline.getDate()).padStart(2, "0"),
  ].join("-");
  const due = deadline ? `{due:${date}${node.deadlineType === "datetime" ? ` ${deadline.toTimeString().slice(0, 5)}` : ""}} ` : "";
  const remind = due && node.remindAt && node.remindType ? `{remind:${node.remindType}} ` : "";

  // 图片接在文字后面，写回时 splitImages 会把幕布图片重新挂到节点上
  const pictures = node.images?.map((image) => `![image](${markdownUrl(IMAGE_HOST + image.uri)})`).join(" ");
  if (pictures) text = text ? text + " " + pictures : pictures;
  return (heading + emoji + task + due + remind + text).trimEnd();
}

export function indentNodeContent(content: string, depth: number, table = false): string {
  // 列表项首行全是 - 时，"- " 前缀会让整行成为分隔线，写回时被并进上一个节点。
  if (depth > 0 && !table) content = content.replace(/^(?=-(?:[ \t]*-)+[ \t]*(?:\n|$))/, "\\");
  if (!content.includes("\n")) return content;
  if (table) return content.replaceAll("\n", "\n" + "  ".repeat(depth));
  const prefix = "  ".repeat(depth + 1);
  return content.split("\n").map((line, index) => {
    if (index === 0) return line;
    return prefix + line.replace(CONTINUATION_BLOCK, "$1\\$2");
  }).join("\n");
}

function nodeToMarkdown(node: MubuNode, depth: number, options: MarkdownOptions): { md: string; table: boolean } {
  const indent = "  ".repeat(depth);
  let note: string;
  try {
    note = htmlToRich(node.note, options.docId).trim();
  } catch (error) {
    if (!(error instanceof TableError)) throw error;
    note = `⚠ ${error.message}，请在幕布网页查看原表，勿将此提示写回`;
  }
  let table = isTable(node.text);
  let content: string;
  try {
    content = nodeContentToMarkdown(node, options.docId);
  } catch (error) {
    if (!(error instanceof TableError)) throw error;
    table = false;
    content = `⚠ ${error.message}，请在幕布网页查看原表，勿将此提示写回`;
  }
  const body = indentNodeContent(content, depth, table);
  // 带 ID 时空节点也输出，才能按 ID 修改或删除它；有子节点时也输出，子节点才不会挂到上一个节点下
  const id = options.includeIds && node.id ? `${body ? " " : ""}<!-- id:${node.id} -->` : "";
  let md = body || id || note || node.children?.length ? `${indent}${table ? "" : depth === 0 ? "## " : "- "}${body}${id}\n` : "";
  if (table) md = "\n" + md + "\n";
  if (note) md += note.split("\n").map((line) => `${indent}  > ${line}\n`).join("");
  for (const child of node.children ?? []) md += nodeToMarkdown(child, depth + 1, options).md;
  return { md, table };
}

// Markdown 没有结束标题层级的语法。仅当顶层表格紧随另一主题时标明层级。
export const ROOT_TABLE = "<!-- mubu:root-table -->";

export function docToMarkdown(name: string | undefined, nodes: MubuNode[], options: MarkdownOptions = {}): string {
  let afterHeading = false;
  return `# ${name || "Untitled"}\n\n` + nodes.map(node => {
    const { md, table } = nodeToMarkdown(node, 0, options);
    const reset = afterHeading && table;
    if (md) afterHeading = !table;
    return (reset ? "\n" + ROOT_TABLE + "\n" : "") + md;
  }).join("");
}

// --- Markdown -> 幕布大纲 ---

interface ParsedNode {
  text: string;
  table?: string[][];
  images?: string[];
  /** 围栏代码块的正文（已去掉围栏和语言标记），写成纯文本 */
  code?: true;
  /** 紧跟在节点下的 > 引用行，作为幕布描述（与 docToMarkdown 的输出对称） */
  note?: string;
  children: ParsedNode[];
}

const BLOCK_PREFIX = /^(?:#{1,6}(?:[ \t]|$)|>|(?:[-+*]|\d+[.)])(?:[ \t]|$)|`{3,}|~{3,})/;
// 正文续行的标记不能开启 Markdown 块，原有反斜杠也要原样保留。
const CONTINUATION_MARKER = /(?:#{1,6}(?=[ \t]|$)|>|[-+*](?=[ \t]|$)|\d+(?=[.)](?:[ \t]|$))|`{3,}|~{3,}|(?=[\t :|-]*\|[\t :|-]*$)[|:-])/;
const CONTINUATION_BLOCK = new RegExp(`^([ \\t]*)(\\\\*${CONTINUATION_MARKER.source})`);
const CONTINUATION_ESCAPE = new RegExp(`^([ \\t]*)\\\\(?=\\\\*${CONTINUATION_MARKER.source})`);

function tableMarkdown(rows: string[][]): string {
  const lines = rows.map(row => "| " + row.map(cell => cell.replace(/[\\|`]/g, "\\$&")
    .replace(/&(?=amp;|lt;|#\d+;)/g, "&amp;").replaceAll("<", "&lt;")
    .replace(/^[^\S\n]+|[^\S\n]+$/gu, spaces => [...spaces].map(s => `&#${s.charCodeAt(0)};`).join(""))
    .replaceAll("\n", "<br>")).join(" | ") + " |");
  lines.splice(1, 0, "| " + rows[0].map(() => "---").join(" | ") + " |");
  return lines.join("\n");
}

function tableCells(line: string, tableWidth?: number) {
  if (!line.includes("|")) return undefined;
  const row = line.trim().replace(/(\|)\s+<!-- id:[\w-]+ -->$/, "$1");
  if (BLOCK_PREFIX.test(row)) return undefined;
  const cells: string[] = [];
  let images: string[] = [];
  let start = 0;
  let cell = "";
  const spans = inlineCodeSpans(row);
  let code = 0;
  for (const match of row.matchAll(/\\(.)|(\|)/g)) {
    while (code < spans.length && spans[code].end <= match.index) code++;
    if (match[2]) {
      if (spans[code]?.start <= match.index) continue;
      cells.push((cell + row.slice(start, match.index)).trim());
      cell = "";
      if (tableWidth !== undefined && cells.length === tableWidth + 1 && row.startsWith("|")) {
        // 直接解析末尾竖线后的附件，网址不经过分列或单元格的实体解码。
        const suffix = row.slice(match.index + 1).trim()
          .replace(/\s+<!-- id:[\w-]+ -->$/, "").replace(/\s*\|$/, "");
        // 只认幕布图片；其他写法（如含空格的本地路径）交给后面的列数检查报错
        if (suffix.startsWith("![") && suffix.includes(IMAGE_HOST)) {
          const split = splitImages(suffix);
          if (!split.text && split.images.length && split.images.every(src => src.startsWith(IMAGE_HOST))) {
            images = split.images;
            break;
          }
        }
      }
    } else if (match[1] === "|" || match[1] === "\\" || match[1] === "`") {
      cell += row.slice(start, match.index) + match[1];
    } else {
      continue;
    }
    start = match.index + match[0].length;
  }
  if (!cells.length) return undefined;
  if (!images.length) cells.push((cell + row.slice(start)).trim());
  if (row.startsWith("|")) cells.shift();
  if (!images.length && row.endsWith("|") && cells.at(-1) === "") cells.pop();
  const values = cells.map(value => value.replace(/<br\s*\/?>/gi, "\n").replaceAll("&lt;", "<")
    .replace(/&#(\d+);/g, (entity, code) => {
      const space = String.fromCharCode(Number(code));
      return Number(code) <= 65535 && /\s/.test(space) ? space : entity;
    }).replaceAll("&amp;", "&"));
  return { cells: values, images };
}

function indentationWidth(whitespace: string): number {
  let width = 0;
  for (const char of whitespace) {
    width += char === "\t" ? 4 - width % 4 : 1;
  }
  return width;
}

function parseTable(lines: string[], index: number, indent: number) {
  const start = index;
  const first = lines[index].trimStart();
  if (!first.includes("|") || !lines[index + 2]?.includes("|")) return;
  const body = parseRichPrefix(first).text;
  const header = body.startsWith("|") ? body : first;
  const headers = tableCells(header)?.cells;
  if (!headers?.length) return;
  const width = headers.length;
  const table = [headers];
  let images: string[] = [];
  while (index + 2 < lines.length) {
    const line = lines[index + 2];
    if (indentationWidth(line.match(/^[ \t]*/)![0]) < indent) break;
    const row = tableCells(line, width);
    if (!row) break;
    const { cells } = row;
    images = row.images;
    if (index === start) {
      if (cells.length !== width || !cells.every(cell => /^:?-+:?$/.test(cell))) return;
    } else {
      if (cells.length > width) throw new Error(`表格第 ${table.length + 1} 行的列数超过表头，请用 \\| 表示单元格内的竖线`);
      while (cells.length < width) cells.push("");
      table.push(cells);
    }
    index += 2;
    if (images.length) break;
  }
  if (index === start) return;
  const text = first.slice(0, first.length - header.length) + tableMarkdown(table);
  return { index, node: { text, table, ...(images.length && { images }), children: [] } };
}

/** 整段输入只是一个围栏代码块时返回正文（规则同 markdownToOutline，多行行内代码不算），否则 undefined */
export function codeBlockText(input: string): string | undefined {
  if (!FENCED_CODE.test(input)) return undefined;
  // 当作列表项解析，才能沿用列表项里区分围栏和多行行内代码的规则
  const nodes = markdownToOutline("- " + input.replace(/\r\n?|\n/g, "$&  "));
  const [node] = nodes;
  return nodes.length === 1 && node.code && !node.children.length && node.note === undefined ? node.text : undefined;
}

export function singleTable(input: string) {
  const lines = input.split(/(\r\n?|\n)/);
  const parsed = parseTable(lines, 0, 0);
  if (!parsed) return;
  if (parsed.index !== lines.length - 1) throw new Error("修改表格时只接受一张完整表格，描述请使用 note 参数");
  return parsed.node;
}

// 支持标题、列表、段落、代码块、引用（转描述）、原生表格；分隔线原样保留为文本
// shortcut: 不支持 HTML 块、脚注、setext 标题等，需要时换成完整的 Markdown 解析器
export function markdownToOutline(markdown: string): ParsedNode[] {
  const roots: ParsedNode[] = [];
  const headings: { level: number; node: ParsedNode }[] = [];
  const list: { indent: number; node: ParsedNode }[] = [];
  // rawTitle：顶层节点首行的原文。有续行说明是 get_doc 读出的多行节点，首行按原文写回，不按标题去掉结尾的 # 和空白
  let paragraph: { parent: ParsedNode | ParsedNode[]; node: ParsedNode; fromHeading?: boolean; rawTitle?: string } | undefined;
  // 最近新建的节点；更深缩进的 > 行挂到它的描述上（标题的缩进记为 -1）
  let last: { indent: number; node: ParsedNode } | undefined;

  // Retain the original separators in fenced code, including CRLF.
  const lines = markdown.split(/(\r\n?|\n)/);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index];
    if (line === ROOT_TABLE && lines[index + 2] === "" && parseRichPrefix(lines[index + 4] ?? "").text.startsWith("| ")) {
      while (headings.length && headings.at(-1)!.level > 1) headings.pop();
      paragraph = undefined;
      continue;
    }
    const headingContinuation = paragraph?.fromHeading && line.startsWith("  ");
    const listContinuation = paragraph && paragraph.parent === paragraph.node && list.length
      && indentationWidth(line.match(/^[ \t]*/)![0]) > list.at(-1)!.indent;
    if (!line.trim() && !headingContinuation && !listContinuation) {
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

    const parsed = parseTable(lines, index, indent);
    if (parsed) {
      index = parsed.index;
      const node = parsed.node;
      siblings.push(node);
      list.push({ indent, node });
      last = { indent, node };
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
      // get_doc 使用二级标题承载顶层节点，后续正文行缩进两个空格
      paragraph = level === 2 && indent === 0 ? { parent: node, node, fromHeading: true, rawTitle: heading[2] ?? "" } : undefined;
      continue;
    }

    const thematicBreak = /^(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,})[ \t]*$/.test(content);
    const item = !thematicBreak && content.match(/^(?:[-+*]|\d+[.)])[ \t]+(.*)/s);
    const fence = (item ? item[1] : content).match(FENCED_CODE);
    if (fence && !(item && fence[1] && inlineCodeEnding(lines, index + 2, fence[1], " ".repeat(indent + 2)))) {
      const marker = fence[1] ?? fence[2];
      const closing = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
      const start = index;
      const column = indent + (item ? content.length - item[1].length : 0);
      const indentOf = (text: string) => indentationWidth(text.match(/^[ \t]*/)![0]);
      // 有结尾围栏就到结尾围栏为止（正文没按列表缩进也算）；没有时在所属列表项结束（缩进不足的非空行）处结束，顶层的延续到文末
      let end = start + 2;
      while (end < lines.length && !closing.test(lines[end])) end += 2;
      const closed = end < lines.length;
      if (closed) index = end;
      else while (index + 2 < lines.length && !(lines[index + 2].trim() && indentOf(lines[index + 2]) < column)) index += 2;
      // 正文按 [行, 换行, 行, …] 排列，不含围栏
      const body = lines.slice(start + 2, closed ? index - 1 : index + 1);
      // 只去掉 Markdown 结构带来的缩进，代码自己的缩进原样保留：结尾围栏比列表内容列多缩进不到 4 列时以它为准；
      // 不足内容列时取正文实际的共同缩进（不超过内容列）；其余情况去掉内容列（或围栏本身缩进）以内的空白
      const closingWidth = closed ? indentOf(lines[index]) : column;
      const limit = closingWidth > column + 3 ? column : closingWidth >= column ? closingWidth
        : Math.min(column, ...body.filter((text, at) => at % 2 === 0 && text.trim()).map(indentOf));
      const dedent = (text: string) => {
        let cut = 0;
        while (cut < text.length && /[ \t]/.test(text[cut]) && indentationWidth(text.slice(0, cut + 1)) <= limit) cut++;
        return text.slice(cut);
      };
      // 首尾空白行读出时会被裁掉，写入时一并去掉，保证读出后可原样写回
      // shortcut: 首行开头的缩进读出时同样会被裁掉（语法里没有表示开头空白的写法），确有需要时再加转义
      const code = body.map((text, at) => at % 2 ? text : dedent(text)).join("").replace(/^(?:[ \t]*(?:\r\n?|\n))+/, "").trimEnd();
      const node: ParsedNode = { text: code, code: true, children: [] };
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
    } else if (headingContinuation && paragraph) {
      if (paragraph.rawTitle !== undefined) {
        // get_doc 把字面 # 转义成 \#，首行结尾裸露的 # 只可能在跨行的代码或公式里；否则是手写的结尾 #，照常去掉
        // shortcut: 按未转义反引号的奇偶和未闭合的 {formula: 判断跨行，多反引号围栏的代码里混用单个反引号时可能误判
        const raw = paragraph.rawTitle;
        const cut = raw.match(/(?:^|[ \t]+)#+[ \t]*$/)?.index;
        const before = cut === undefined ? raw : raw.slice(0, cut);
        const spansLines = (before.match(/(?<!\\)`/g)?.length ?? 0) % 2 === 1
          || [...before.matchAll(/\{formula:/g)].some(match => formulaEnd(before, match.index + 9) === undefined);
        paragraph.node.text = spansLines ? raw : before;
        paragraph.rawTitle = undefined;
      }
      paragraph.node.text += "\n" + line.slice(2).replace(CONTINUATION_ESCAPE, "$1");
    } else {
      // 前面没有可挂描述的节点时，引用当普通段落，去掉 >
      const continuationIndent = listParent && list.at(-1)!.indent + 2;
      const continuation = listContinuation && continuationIndent && line.startsWith(" ".repeat(continuationIndent))
        ? line.slice(continuationIndent).replace(CONTINUATION_ESCAPE, "$1")
        : content;
      const text = quote ? quote[1] : listParent ? continuation : line;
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
