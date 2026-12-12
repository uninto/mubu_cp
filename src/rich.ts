// Markdown 风格的格式语法 -> 幕布节点 HTML 与节点字段（标题、图标、待办）
import { randomBytes } from "node:crypto";

export interface MentionTarget {
  docId: string;
  nodeId: string;
  label: string;
}

export interface RichPrefix {
  text: string;
  heading?: number;
  emoji?: string;
  taskStatus?: number;
  /** {due:...} 原文，由 taskDate 换算成幕布字段 */
  due?: string;
  remind?: string;
}

export const randomId = () => randomBytes(8).toString("base64url").slice(0, 10);

// 反斜杠转义：\* \[ 等先换成私用区占位字符躲过格式匹配，输出时再还原成字面字符
const ESCAPE = /\\([!-/:-@[-`{-~])/g;
const hideEscape = (char: string) => String.fromCharCode(0xe000 + char.charCodeAt(0));
const restoreEscapes = (value: string) =>
  value.replace(/[-]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xe000));
export const unescapeMarkdown = (value: string) => value.replace(ESCAPE, "$1");

export const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttr = (value: string) => escapeHtml(value).replaceAll('"', "&quot;");
// 幕布编辑区是 white-space: pre-wrap，换行存原样 \n；写 <br> 会被网页编辑器丢掉
const plain = (value: string) => escapeHtml(value).replace(/\r\n?/g, "\n");
const span = (cls: string, value: string) => `<span${cls ? ` class="${cls}"` : ""}>${plain(value)}</span>`;

/** 按源文顺序解析代码，同时可收集代码外的链接、图片和关联范围。 */
export function inlineCodeSpans(source: string, protectedRanges?: { start: number; end: number }[]): { start: number; end: number; text: string }[] {
  const runs = [...source.matchAll(/`+/g)];
  if (runs.length < 2 && !protectedRanges) return [];
  const nextByLength = new Map<number, number>();
  const closing: { same?: number; shorter?: number }[] = [];
  for (let index = runs.length - 1; index >= 0; index--) {
    const length = runs[index][0].length;
    closing[index] = { same: nextByLength.get(length), shorter: nextByLength.get(length - 1) };
    nextByLength.set(length, index);
  }
  const spans: { start: number; end: number; text: string }[] = [];
  const linkStart = /\\[!-/:-@[-`{-~]|!?\[/g;
  let nextMarker = source.includes("](") || source.includes("]]") ? linkStart.exec(source) : null;
  const labelBoundary = /\\[\s\S]|(\])/g;
  const mentionBoundary = /\\[\s\S]|(\]\])/g;
  let labelEnd = -1;
  let mentionEnd = -1;
  let destinationEnd = 0;
  let linkEnd = 0;
  for (let index = 0; index < runs.length || protectedRanges && nextMarker; index++) {
    const opening = runs[index];
    if (opening && opening.index < linkEnd) continue;
    // 较早开始的链接或代码先占用范围，网址中的反引号不能开启代码。
    while (nextMarker && (!opening || nextMarker.index < opening.index)) {
      const { 0: mark, index: start } = nextMarker;
      const escapedImage = mark === "\\!" && source[linkStart.lastIndex] === "[";
      let end = 0;
      if (mark === "[" && source[start + 1] === "[") {
        const labelStart = start + 2;
        if (labelStart > mentionEnd) mentionEnd = nextBoundary(mentionBoundary, source, labelStart);
        if (mentionEnd > labelStart && mentionEnd < source.length) end = mentionEnd + 2;
      }
      if (!end && (escapedImage || mark === "[" || mark === "![")) {
        const bracket = escapedImage ? linkStart.lastIndex : linkStart.lastIndex - 1;
        if (bracket >= labelEnd) {
          labelEnd = nextBoundary(labelBoundary, source, bracket + 1);
          destinationEnd = source[labelEnd + 1] === "(" ? inlineLinkDestination(source, labelEnd + 2)?.end ?? 0 : 0;
        }
        if (destinationEnd && (mark !== "[" || validLinkLabel(source, bracket + 1, labelEnd))) end = destinationEnd;
      }
      if (end) {
        protectedRanges?.push({ start, end });
        linkStart.lastIndex = linkEnd = end;
      }
      nextMarker = linkStart.exec(source);
      if (opening && opening.index < linkEnd) break;
    }
    if (!opening) break;
    if (opening.index < linkEnd) continue;
    let start = opening.index;
    let length = opening[0].length;
    let slash = start - 1;
    while (source[slash] === "\\") slash--;
    if ((start - slash - 1) % 2) {
      start++;
      length--;
    }
    const close = start === opening.index ? closing[index].same : closing[index].shorter;
    if (close === undefined) continue;
    const end = runs[close].index + length;
    let text = source.slice(start + length, runs[close].index);
    if (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text)) text = text.slice(1, -1);
    spans.push({ start, end, text });
    index = close;
    if (nextMarker && nextMarker.index < end) {
      linkStart.lastIndex = end;
      nextMarker = linkStart.exec(source);
    }
  }
  return spans;
}

function nextBoundary(pattern: RegExp, source: string, start: number): number {
  pattern.lastIndex = start;
  let match;
  do { match = pattern.exec(source); } while (match && !match[1]);
  return match?.index ?? source.length;
}

// 一次算出整段文字里每个左括号对应的右括号和下一个空白的位置，免得每个链接都从头扫到串尾
let parenCache: { source: string; close: Int32Array; space: Int32Array } | undefined;
function parenIndex(source: string) {
  if (parenCache?.source === source) return parenCache;
  // -2：不是左括号（或被转义）；-1：没有配对的右括号
  const close = new Int32Array(source.length).fill(-2);
  const space = new Int32Array(source.length + 1).fill(source.length);
  const open: number[] = [];
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "\\" && /[!-/:-@[-`{-~]/.test(source[index + 1] ?? "")) index++;
    else if (char === "(") { close[index] = -1; open.push(index); }
    else if (char === ")" && open.length) close[open.pop()!] = index;
  }
  for (let index = source.length - 1; index >= 0; index--) space[index] = /\s/.test(source[index]) ? index : space[index + 1];
  return parenCache = { source, close, space };
}

/** 从左括号后开始读网址，区分网址内的括号与外层结束括号 */
export function inlineLinkDestination(source: string, start: number): { end: number; href: string } | undefined {
  if (source[start - 1] === "(") {
    const { close, space } = parenIndex(source);
    const end = close[start - 1];
    if (end !== -2) return end > start && space[start] > end ? { end: end + 1, href: source.slice(start, end) } : undefined;
  }
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (/\s/.test(char)) return;
    if (char === "\\" && /[!-/:-@[-`{-~]/.test(source[index + 1] ?? "")) {
      index++;
    } else if (char === "(") {
      depth++;
    } else if (char === ")" && depth-- === 0) {
      if (index > start) return { end: index + 1, href: source.slice(start, index) };
      return;
    }
  }
}

// 一次算出每个位置之后第一个未转义的 ]，以及后面紧跟 ] 的那个，免得每个未闭合的 [ 都扫到串尾
let bracketCache: { source: string; close: Int32Array; double: Int32Array } | undefined;
function bracketIndex(source: string) {
  if (bracketCache?.source === source) return bracketCache;
  const escaped = new Uint8Array(source.length);
  for (let index = 0; index < source.length - 1; index++) if (source[index] === "\\") escaped[++index] = 1;
  const close = new Int32Array(source.length + 1).fill(-1);
  const double = new Int32Array(source.length + 1).fill(-1);
  for (let index = source.length - 1; index >= 0; index--) {
    const closing = source[index] === "]" && !escaped[index];
    close[index] = closing ? index : close[index + 1];
    double[index] = closing && source[index + 1] === "]" ? index : double[index + 1];
  }
  return bracketCache = { source, close, double };
}

/** [[ 开头的关联：返回关联文字和结束位置；文字不能为空，到第一个未转义的 ]] 为止 */
function readMention(source: string, start: number): { label: string; end: number } | undefined {
  if (source[start] !== "[" || source[start + 1] !== "[") return;
  const close = bracketIndex(source).double[start + 2] ?? -1;
  if (close > start + 2) return { label: source.slice(start + 2, close), end: close + 2 };
}

function validLinkLabel(source: string, start: number, end: number): boolean {
  if (start === end) return false;
  // [=文字=] 原本优先作为挖空格式，即使它紧跟着括号。
  if (end - start < 3 || source[start] !== "=" || source[end - 1] !== "=") return true;
  let slash = end - 2;
  while (source[slash] === "\\") slash--;
  return (end - slash - 2) % 2 === 1;
}

function readInlineLink(source: string, start: number, image: boolean) {
  if (source[start] !== "[") return;
  const close = bracketIndex(source).close[start + 1] ?? -1;
  if (close < 0 || source[close + 1] !== "(") return;
  const label = source.slice(start + 1, close);
  if (!image && !validLinkLabel(source, start + 1, close)) return;
  const destination = inlineLinkDestination(source, close + 2);
  if (destination) return { ...destination, label };
}

// 标签规则照抄幕布网页前端（tb 正则）：# 前是开头、分隔符或汉字，标签到分隔符或结尾为止
// shortcut: 只在同一段文字内判断边界（格式交界处与网页可能不同），也不生成网页开启 atTagEnabled 时的 @标签
const TAG_SEP = String.raw`(),.!?';:（），。！？“”"；：/\[\]​\s*` + "`~～<>";
const TAG_LEFT_SEP = TAG_SEP + "\\u4e00-\\u9fa5";
const TAG = new RegExp(`(^|[${TAG_LEFT_SEP}])(#[^#${TAG_SEP}]+?)(?=$|[${TAG_SEP}])`, "g");
const ESCAPED_HASH = String.fromCharCode(0xe000 + "#".charCodeAt(0));
const TAG_BOUNDARY = "\u200b\u200b";
/** 读出时隔开文字末尾的“!”和紧随的链接，免得写回时被当成图片；写入时移除 */
export const LINK_AFTER_BANG = TAG_BOUNDARY;
const tagLeft = new RegExp(`[${TAG_LEFT_SEP}]`);
const tagRight = new RegExp(`[${TAG_SEP}]`);

/** 为贴着正文的标签保留边界，写入时移除这对零宽分隔符。 */
export function tagBoundary(left: string, right: string, leftTag: boolean, rightTag: boolean): string {
  return (leftTag && !tagRight.test(right)) || (rightTag && !tagLeft.test(left)) ? TAG_BOUNDARY : "";
}

/** 一段无格式语法的文字：识别其中的 #标签，其余按普通文字输出 */
function textWithTags(cls: string, value: string): string {
  // 除 \# 外的转义先还原，字面符号才能按网页规则充当分隔符
  const visible = value.replace(/[-]/g, (char) => (char === ESCAPED_HASH ? char : restoreEscapes(char)));
  const tagCls = cls ? `${cls} tag` : "tag";
  let html = "";
  let last = 0;
  for (const match of visible.matchAll(TAG)) {
    const start = match.index + match[1].length;
    const before = visible.slice(last, start);
    const text = before.endsWith(TAG_BOUNDARY) ? before.slice(0, -TAG_BOUNDARY.length) : before;
    if (text) html += span(cls, restoreEscapes(text));
    html += span(tagCls, restoreEscapes(match[2]));
    last = start + match[2].length;
    if (visible.startsWith(TAG_BOUNDARY, last)) last += TAG_BOUNDARY.length;
  }
  return last < visible.length ? html + span(cls, restoreEscapes(visible.slice(last))) : html;
}

// 节点开头的标记：{h1}-{h3} 标题、{emoji:X} 图标、[ ] / [x] 待办、{due:日期[ 时间]} 日期、{remind:类型} 提醒，可任意组合；
// 花括号标记后空格可省，待办标记后必须有空格，免得开头的 [x](链接) 被当成待办
const PREFIX = /^(?:(?:\{h([1-3])\}|\{emoji:([^}\s]+)\}|\{due:([^}]+)\}|\{remind:([^}\s]+)\})[ \t]*|\[([ xX])\](?:[ \t]+|$))/;

export function parseRichPrefix(source: string): RichPrefix {
  const result: RichPrefix = { text: source };
  for (let match; (match = result.text.match(PREFIX));) {
    if (match[1]) result.heading = Number(match[1]);
    else if (match[2]) result.emoji = match[2];
    else if (match[3]) result.due = match[3].trim();
    else if (match[4]) result.remind = match[4];
    else result.taskStatus = match[5] === " " ? 1 : 2;
    result.text = result.text.slice(match[0].length);
  }
  return result;
}

/** 幕布待办日期字段：deadline / remindAt 是秒级时间戳，0 表示没有 */
export interface TaskDate {
  deadline: number;
  remindAt: number;
  deadlineType: "date" | "datetime";
  remindType: string;
}

// 提醒选项照抄幕布网页的日期菜单：带时间的按提前毫秒数，只有日期的在提前若干天的 09:00
const TIME_REMINDS: Record<string, number> = {
  on_target_time: 0, before_5_min: 3e5, before_10_min: 6e5, before_30_min: 18e5,
  before_1_hour: 36e5, before_2_hour: 72e5, before_1_day: 864e5, before_2_day: 1728e5,
};
const DATE_REMINDS: Record<string, number> = {
  day_09_00: 0, before_1_day_09_00: 1, before_2_day_09_00: 2, before_3_day_09_00: 3, before_7_day_09_00: 7,
};

/** {due:YYYY-MM-DD[ HH:MM]} {remind:类型} -> 幕布字段，按 MCP 进程所在时区解释；没写 {due} 返回 undefined */
export function taskDate({ due, remind }: Pick<RichPrefix, "due" | "remind">): TaskDate | undefined {
  if (!due) {
    if (remind) throw new Error(`{remind:${remind}} 必须和 {due:日期} 一起写`);
    return undefined;
  }
  const parts = due.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (!parts) throw new Error(`日期格式应为 {due:2026-01-31} 或 {due:2026-01-31 09:30}：${due}`);
  const [year, month, day, hour = 0, minute = 0] = parts.slice(1).map((value) => (value === undefined ? undefined : Number(value)));
  const date = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4] ?? "00"}:${parts[5] ?? "00"}:00`);
  if (date.getFullYear() !== year || date.getMonth() !== month! - 1 || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute) {
    throw new Error(`日期不存在：${due}`);
  }
  const timed = parts[4] !== undefined;
  let remindAt = 0;
  if (remind) {
    const table = timed ? TIME_REMINDS : DATE_REMINDS;
    if (!Object.hasOwn(table, remind)) {
      throw new Error(`{remind:${remind}} 不适用于${timed ? "带时间" : "只有日期"}的 {due}，可选：${Object.keys(table).join(" ")}`);
    }
    const at = new Date(date);
    if (timed) {
      at.setTime(at.getTime() - table[remind]);
    } else {
      at.setDate(at.getDate() - table[remind]);
      at.setHours(9);
    }
    remindAt = at.getTime() / 1000;
  }
  return { deadline: date.getTime() / 1000, remindAt, deadlineType: timed ? "datetime" : "date", remindType: remind ?? "" };
}

type InlineAtom = { code: string } | { literal: string } | { mention: string } | { label: string; href: string };

// 先把代码、链接、关联保留下来，格式标记不会误匹配其中的星号和反斜杠。
function protectInline(source: string, atoms: InlineAtom[]): string {
  const codeSpans = new Map(inlineCodeSpans(source).map((span) => [span.start, span]));
  const marker = /\\([!-/:-@[-`{-~])|\[|`+|[\x00\x01-]/g;
  let cursor = 0;
  let protectedText = "";
  for (let match; (match = marker.exec(source));) {
    const { index } = match;
    const code = codeSpans.get(index);
    let atom: InlineAtom | undefined;
    let end = marker.lastIndex;
    if (code) {
      atom = { code: code.text };
      end = code.end;
    } else if (match[0] === "[" || match[0] === "\\!" && source[end] === "[") {
      const escapedImage = match[0] === "\\!";
      const reference = escapedImage ? undefined : readMention(source, index);
      if (reference) {
        atom = { mention: unescapeMarkdown(reference.label) };
        end = reference.end;
      } else {
        const link = readInlineLink(source, escapedImage ? end : index, escapedImage);
        if (link) {
          end = link.end;
          atom = escapedImage ? { literal: unescapeMarkdown(source.slice(index, end)) }
            : { label: unescapeMarkdown(link.label), href: unescapeMarkdown(link.href) };
        }
      }
    } else if (!match[1] && match[0][0] !== "`") {
      atom = { literal: match[0] };
    }

    if (!atom && !match[1]) continue;
    const replacement = atom ? `\x00${atoms.push(atom) - 1}\x00` : hideEscape(match[1]);
    protectedText += source.slice(cursor, index) + replacement;
    cursor = marker.lastIndex = end;
  }
  return protectedText + source.slice(cursor);
}

const EMPHASIS = ["", "italic", "bold", "bold italic"];

// 每段连续星号可以先关闭内层格式，再关闭外层或开启下一段（如 **粗***斜*）。
function pairEmphasis(source: string): string {
  const open: { index: number; width: number }[] = [];
  const delimiters = new Map<number, { width: number; token: string }>();
  const runs = [...source.matchAll(/\*+/g)];
  for (const [index, match] of runs.entries()) {
    let start = match.index;
    let remaining = match[0].length;
    const precededByText = start > 0 && !/\s/.test(source[start - 1]);
    const nextRun = runs[index + 1];
    // 空白包围的双星号不能拆开下一段星号即可闭合的粗斜体。
    if (remaining === 2 && open.at(-1)?.width === 3 && !precededByText && /\s/.test(source[start + remaining] ?? "")
      && nextRun?.[0].length === 3 && /\S/.test(source[nextRun.index - 1])) continue;
    while (open.length && remaining) {
      const opening = open.at(-1)!;
      const width = Math.min(opening.width, remaining);
      // 斜体内的 ** 优先开启粗体；下一段只有单星号时仍能拆成相邻斜体。
      const adjacentItalics = nextRun?.[0].length === 1 && /\S/.test(source[start + remaining] ?? "");
      if (width === 1 && (!precededByText || opening.width === 2 || remaining === 2 && !adjacentItalics)) {
        // 一个没有闭合的斜体标记不能挡住外层粗体的结束。
        if (opening.width !== 1 || remaining < 2 || !open.slice(0, -1).some((run) => run.width >= 2)) break;
        open.pop();
        continue;
      }
      if (width === 3 && !precededByText) break;
      opening.width -= width;
      remaining -= width;
      const id = delimiters.size;
      delimiters.set(opening.index + opening.width, { width, token: `\x01${id}:${EMPHASIS[width]}\x01` });
      delimiters.set(start, { width, token: `\x01${id}:/${width}\x01` });
      if (!opening.width) open.pop();
      start += width;
    }
    const next = source[start + remaining];
    if (remaining === 2 || (remaining === 1 || remaining === 3) && next && !/\s/.test(next)) {
      open.push({ index: start, width: remaining });
    }
  }
  let normalized = "";
  let cursor = 0;
  for (const [index, { width, token }] of [...delimiters].sort(([left], [right]) => left - right)) {
    normalized += source.slice(cursor, index) + token;
    cursor = index + width;
  }
  return normalized + source.slice(cursor);
}

// 不同类型的格式允许嵌套，也可以跨换行。
const INLINE = new RegExp([
  /\x00(?<atom>\d+)\x00/.source,
  /\x01(?<delimiter>\d+):(?<emphasis>bold italic|bold|italic)\x01(?<emphasized>.+?)\x01\k<delimiter>:\/[123]\x01/.source,
  /\[=(?<mask>.+?)=\]/.source,
  /~~(?<strikethrough>.+?)~~/.source,
  /==(?<highlight>.+?)==/.source,
  /<u>(?<underline>.+?)<\/u>/.source,
  /\{(?<color>red|yellow|green|blue|purple)\}(?<colored>.+?)\{\/\k<color>\}/.source,
  /\{bg-(?<bg>yellow|red|grey|olive|blue|pink|cyan)\}(?<background>.+?)\{\/bg-\k<bg>\}/.source,
].join("|"), "gs");

export function renderRichText(raw: string, resolveMention: (label: string) => MentionTarget): string {
  raw = raw.replaceAll("!" + LINK_AFTER_BANG + "[", "![");
  if (!/[\\[`*~=<{#\x00\x01-]/.test(raw)) return span("", raw);
  const atoms: InlineAtom[] = [];
  return renderInline(pairEmphasis(protectInline(raw, atoms)), [], atoms, resolveMention) || "<span></span>";
}

function renderInline(source: string, classes: string[], atoms: InlineAtom[], resolveMention: (label: string) => MentionTarget): string {
  const wrap = (value: string) => textWithTags(classes.join(" "), value.replace(/\x01\d+:(bold italic|bold|italic|\/[123])\x01/g,
    (_, mark: string) => "*".repeat(mark[0] === "/" ? Number(mark[1]) : EMPHASIS.indexOf(mark))));
  const nested = (value: string, cls: string) => renderInline(value, [...classes, cls], atoms, resolveMention);
  let html = "";
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    if (match.index > last) html += wrap(source.slice(last, match.index));
    last = match.index + match[0].length;
    const groups = match.groups!;
    if (groups.atom !== undefined) html += renderAtom(atoms[Number(groups.atom)], classes, resolveMention);
    else if (groups.emphasis) html += nested(groups.emphasized, groups.emphasis);
    else if (groups.mask) html += nested(groups.mask, "mask");
    else if (groups.strikethrough) html += nested(groups.strikethrough, "strikethrough");
    else if (groups.highlight) html += nested(groups.highlight, "highlight-yellow");
    else if (groups.underline) html += nested(groups.underline, "underline");
    else if (groups.color) html += nested(groups.colored, `text-color-${groups.color}`);
    else html += nested(groups.background, `highlight-${groups.bg}`);
  }
  if (last < source.length) html += wrap(source.slice(last));
  return html;
}

function renderAtom(atom: InlineAtom, classes: string[], resolveMention: (label: string) => MentionTarget): string {
  if ("code" in atom) return span([...classes, "codespan"].join(" "), atom.code);
  if ("literal" in atom) return span(classes.join(" "), atom.literal);
  if ("mention" in atom) {
    const { docId, nodeId, label } = resolveMention(atom.mention);
    const dataText = encodeURIComponent(JSON.stringify([{ type: 1, text: label, style: {} }]));
    return `<span class="${[...classes, "node-mention"].join(" ")}" id="${randomId()}" spellcheck="false" contenteditable="false" `
      + `data-doc="${escapeAttr(docId)}" data-node="${escapeAttr(nodeId)}" data-text="${dataText}"><span>${plain(label)}</span></span>`;
  }
  if (!/^https?:\/\//i.test(atom.href)) throw new Error(`链接只支持 http(s) 网址：${atom.href}`);
  return `<a class="${[...classes, "content-link"].join(" ")}" data-id="${randomId()}" target="_blank" spellcheck="false" rel="noreferrer" `
    + `href="${escapeAttr(atom.href)}"><span class="content-link-text">${plain(atom.label)}</span></a>`;
}
