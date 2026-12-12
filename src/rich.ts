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

interface BacktickRun {
  index: number;
  start: number;
  length: number;
  close?: number;
}

// 行内代码和链接标签共用配对索引。首个反引号被转义时，按短一位的围栏查找。
function backtickRuns(source: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  for (const { 0: ticks, index } of source.matchAll(/`+/g)) {
    let slash = index - 1;
    while (source[slash] === "\\") slash--;
    const skip = (index - slash - 1) % 2;
    runs.push({ index, start: index + skip, length: ticks.length - skip });
  }
  if (runs.length < 2) return runs;
  const nextByLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index];
    run.close = nextByLength.get(run.length);
    // 代码内部的反斜杠不转义结束围栏，作为结束符时按原长度配对。
    nextByLength.set(run.start - run.index + run.length, index);
  }
  return runs;
}

/** 按源文顺序解析代码，同时可收集代码外的链接、图片和关联范围。 */
export function inlineCodeSpans(source: string, protectedRanges?: { start: number; end: number }[]): { start: number; end: number; text: string }[] {
  const hasCode = source.includes("`");
  if (!hasCode && !protectedRanges) return [];
  const hasLink = source.includes("](");
  const runs = hasCode ? (hasLink ? bracketIndex(source).runs : backtickRuns(source)) : [];
  if (runs.length < 2 && !protectedRanges) return [];
  const spans: { start: number; end: number; text: string }[] = [];
  // 公式与链接一样占用范围：公式里的反引号不与外面的配对，公式里的图片也不拆出
  const linkStart = /\\[!-/:-@[-`{-~]|!?\[|\{formula:/g;
  let nextMarker = hasLink || source.includes("]]") || source.includes("{formula:") ? linkStart.exec(source) : null;
  let linkEnd = 0;
  for (let index = 0; index < runs.length || protectedRanges && nextMarker; index++) {
    const opening = runs[index];
    // 较早开始的链接或代码先占用范围，网址中的反引号不能开启代码。
    while (nextMarker && (!opening || nextMarker.index < opening.index)) {
      const { 0: mark, index: start } = nextMarker;
      const escapedImage = mark === "\\!" && source[linkStart.lastIndex] === "[";
      const formulaClose = mark === "{formula:" ? formulaEnd(source, linkStart.lastIndex) : undefined;
      let end = mark === "[" ? readMention(source, start)?.end : formulaClose !== undefined ? formulaClose + 1 : undefined;
      if (!end && hasLink && (escapedImage || mark === "[" || mark === "![")) {
        const bracket = escapedImage ? linkStart.lastIndex : linkStart.lastIndex - 1;
        end = readInlineLink(source, bracket, mark !== "[")?.end;
      }
      if (end) {
        protectedRanges?.push({ start, end });
        linkStart.lastIndex = linkEnd = end;
      }
      nextMarker = linkStart.exec(source);
    }
    if (!opening) break;
    if (opening.index < linkEnd) continue;
    const { start, length, close } = opening;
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

// 链接、关联和图片扫描共享未转义的方括号位置，免得每个未闭合的 [ 都扫到串尾。
let bracketCache: { source: string; runs: BacktickRun[]; open: Int32Array; close: Int32Array; literalClose: Int32Array; double: Int32Array } | undefined;
function bracketIndex(source: string) {
  if (bracketCache?.source === source) return bracketCache;
  const escaped = new Uint8Array(source.length);
  for (let index = 0; index < source.length - 1; index++) if (source[index] === "\\") escaped[++index] = 1;
  const open = new Int32Array(source.length + 1).fill(source.length);
  const close = new Int32Array(source.length + 1).fill(-1);
  const double = new Int32Array(source.length + 1).fill(-1);
  const runs = backtickRuns(source);
  let runIndex = runs.length - 1;
  const labelEnd = runs.length >= 2 ? new Int32Array(source.length + 1).fill(-1) : undefined;
  // 不到两段反引号时，两种右括号位置相同。
  const literalClose = labelEnd ? new Int32Array(source.length + 1).fill(-1) : close;
  for (let index = source.length - 1; index >= 0; index--) {
    const closing = source[index] === "]" && !escaped[index];
    // ![ 开始图片，也会阻止外层文字链接把图片的 ] 当作自己的结束符。
    const opening = source[index] === "[" && !escaped[index] && (source[index - 1] === "!" || source[index + 1] !== "]");
    open[index] = opening ? index : open[index + 1];
    close[index] = closing ? index : close[index + 1];
    double[index] = closing && source[index + 1] === "]" ? index : double[index + 1];
    if (labelEnd) {
      literalClose[index] = closing ? index : literalClose[index + 1];
      // 在标签中跳过完整的图片。后面如有配对的 ](，它可以证明前面的 ]( 只是代码的一部分。
      const imageClose = !escaped[index] && source[index] === "!" && source[index + 1] === "[" ? literalClose[index + 2] : -1;
      const image = imageClose >= 0 && source[imageClose + 1] === "(" ? inlineLinkDestination(source, imageClose + 2) : undefined;
      labelEnd[index] = image ? labelEnd[image.end] : closing ? index : opening ? -1 : labelEnd[index + 1];
    }
    // 跳过链接文字里的代码，同时保留在链接末尾出现的未闭合反引号。
    if (runs[runIndex]?.index === index) {
      const { close: closingRun, length } = runs[runIndex--];
      if (closingRun === undefined) continue;
      const end = runs[closingRun].index + length;
      const beforeCodeEnd = close[index];
      const earlyLink = beforeCodeEnd >= 0 && beforeCodeEnd < end && open[index] > beforeCodeEnd
        && source[beforeCodeEnd + 1] === "(";
      const afterCode = labelEnd?.[end] ?? -1;
      if (earlyLink && !(afterCode >= 0 && source[afterCode + 1] === "(" && inlineLinkDestination(source, afterCode + 2))) continue;
      open[index] = open[end];
      close[index] = close[end];
      if (labelEnd) labelEnd[index] = afterCode;
    }
  }
  return bracketCache = { source, runs, open, close, literalClose, double };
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
  const brackets = bracketIndex(source);
  // 图片说明是字面文字，反引号不能跨过第一个未转义的 ]。
  const close = (image ? brackets.literalClose : brackets.close)[start + 1] ?? -1;
  if (close < 0 || source[close + 1] !== "(") return;
  // 普通左方括号和挖空的 [= 不能抢占后续链接的 ](，图片说明由拆图逻辑处理。
  if (!image && (brackets.open[start + 1] < close || !validLinkLabel(source, start + 1, close))) return;
  const destination = inlineLinkDestination(source, close + 2);
  if (destination) return { ...destination, label: source.slice(start + 1, close) };
}

// 标签规则照抄幕布网页前端（tb 正则）：# 前是开头、分隔符或汉字，标签到分隔符或结尾为止
// shortcut: 只在同一段文字内判断边界（格式交界处与网页可能不同），也不生成网页开启 atTagEnabled 时的 @标签
const TAG_SEP = String.raw`(),.!?';:（），。！？“”"；：/\[\]​\s*` + "`~～<>";
const TAG_LEFT_SEP = TAG_SEP + "\\u4e00-\\u9fa5";
const TAG = new RegExp(`(^|[${TAG_LEFT_SEP}])(#[^#${TAG_SEP}]+?)(?=$|[${TAG_SEP}])`, "g");
const ESCAPED_HASH = String.fromCharCode(0xe000 + "#".charCodeAt(0));
const TAG_BOUNDARY = "\u200b\u200b";
/** 隔开文字末尾的“!”和紧随的链接、关联或挖空，只在写回这些格式时移除 */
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
  if (due === undefined) {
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
  const deadline = date.getTime() / 1000;
  if (deadline === 0) throw new Error("截止时间对应时间戳 0，幕布会将其视为未设置");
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
    if (remindAt === 0) throw new Error("提醒时间对应时间戳 0，幕布会将其视为未设置");
  }
  return { deadline, remindAt, deadlineType: timed ? "datetime" : "date", remindType: remind ?? "" };
}

type InlineAtom = { code: string } | { literal: string } | { mention: string } | { label: string; href: string } | { formula: string };

/** {formula:LaTeX} 的结束位置：按花括号配对，反斜杠后的字符（如 \{、\\）不计；不配对时返回 undefined */
export function formulaEnd(source: string, start: number): number | undefined {
  let depth = 1;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === "\\") index++;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index;
  }
}

// 先把代码、链接、关联保留下来，格式标记不会误匹配其中的星号和反斜杠。
function protectInline(source: string, atoms: InlineAtom[]): string {
  const codeSpans = inlineCodeSpans(source);
  const hasLink = source.includes("](");
  const marker = /\\([!-/:-@[-`{-~])|\[|`+|[\x00\x01-]|\{formula:/g;
  let cursor = 0;
  let codeIndex = 0;
  let protectedText = "";
  for (let match; (match = marker.exec(source));) {
    const { index } = match;
    while (codeSpans[codeIndex]?.start < index) codeIndex++;
    const code = codeSpans[codeIndex];
    let atom: InlineAtom | undefined;
    let end = marker.lastIndex;
    if (code?.start === index) {
      atom = { code: code.text };
      end = code.end;
    } else if (match[0] === "[" || match[0] === "\\!" && source[end] === "[") {
      const escapedImage = match[0] === "\\!";
      const reference = escapedImage ? undefined : readMention(source, index);
      if (reference) {
        atom = { mention: unescapeMarkdown(reference.label) };
        end = reference.end;
      } else if (hasLink) {
        const link = readInlineLink(source, escapedImage ? end : index, escapedImage);
        if (link) {
          end = link.end;
          atom = escapedImage ? { literal: unescapeMarkdown(source.slice(index, end)) }
            : { label: unescapeMarkdown(link.label), href: unescapeMarkdown(link.href) };
        }
      }
    } else if (match[0] === "{formula:") {
      // 公式内容原样保留，不解析其中的格式符号
      const close = formulaEnd(source, end);
      if (close !== undefined) {
        atom = { formula: source.slice(end, close) };
        end = close + 1;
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
  if (!source.includes("*")) return source;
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
        if (opening.width !== 1 || remaining < 2 || !open.some((run) => run.width >= 2)) break;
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
  if (!/[\\[`*~=<{#\x00\x01-]/.test(raw)) return span("", raw);
  const atoms: InlineAtom[] = [];
  return renderInline(pairEmphasis(protectInline(raw, atoms)), [], atoms, resolveMention) || "<span></span>";
}

function renderInline(source: string, classes: string[], atoms: InlineAtom[], resolveMention: (label: string) => MentionTarget): string {
  const wrap = (value: string) => textWithTags(classes.join(" "), value.replace(/\x01\d+:(bold italic|bold|italic|\/[123])\x01/g,
    (_, mark: string) => "*".repeat(mark[0] === "/" ? Number(mark[1]) : EMPHASIS.indexOf(mark))));
  // 嵌套的同种格式（如斜体里的粗斜体）只保留一个 class，幕布不认重复的 class
  const nested = (value: string, cls: string) => renderInline(value, [...new Set([...classes, ...cls.split(" ")])], atoms, resolveMention);
  let html = "";
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    const groups = match.groups!;
    const atom = groups.atom === undefined ? undefined : atoms[Number(groups.atom)];
    if (match.index > last) {
      const before = source.slice(last, match.index);
      const bracketFormat = groups.mask !== undefined || (atom && ("href" in atom || "mention" in atom));
      html += wrap(bracketFormat && before.endsWith("!" + LINK_AFTER_BANG) ? before.slice(0, -LINK_AFTER_BANG.length) : before);
    }
    last = match.index + match[0].length;
    if (atom) html += renderAtom(atom, classes, resolveMention);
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
  if ("formula" in atom) {
    // 幕布公式：LaTeX 以 URL 编码存在 data-raw，可见内容是零宽空格
    return `<span class="${[...classes, "formula"].join(" ")}" data-raw="${escapeAttr(encodeURIComponent(atom.formula))}" contenteditable="false">\u{200b}</span>`;
  }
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
