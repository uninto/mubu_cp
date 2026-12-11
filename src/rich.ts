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
const hideEscapes = (value: string) =>
  value.replace(/\\([!-/:-@[-`{-~])/g, (_, char: string) => String.fromCharCode(0xe000 + char.charCodeAt(0)));
const restoreEscapes = (value: string) =>
  value.replace(/[-]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xe000));

const escapeHtml = (value: string) =>
  restoreEscapes(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttr = (value: string) => escapeHtml(value).replaceAll('"', "&quot;");
// 幕布编辑区是 white-space: pre-wrap，换行存原样 \n；写 <br> 会被网页编辑器丢掉
const plain = (value: string) => escapeHtml(value).replace(/\r\n?/g, "\n");
const span = (cls: string, value: string) => `<span${cls ? ` class="${cls}"` : ""}>${plain(value)}</span>`;

// 标签规则照抄幕布网页前端（tb 正则）：# 前是开头、分隔符或汉字，标签到分隔符或结尾为止
// shortcut: 只在同一段文字内判断边界（格式交界处与网页可能不同），也不生成网页开启 atTagEnabled 时的 @标签
const TAG_SEP = String.raw`(),.!?';:（），。！？“”"；：/\[\]​\s*` + "`~～<>";
const TAG = new RegExp(`(^|[${TAG_SEP}]|[\\u4e00-\\u9fa5])(#[^#${TAG_SEP}]+?)(?=$|[${TAG_SEP}])`, "g");
const ESCAPED_HASH = String.fromCharCode(0xe000 + "#".charCodeAt(0));

/** 一段无格式语法的文字：识别其中的 #标签，其余按普通文字输出 */
function textWithTags(cls: string, value: string): string {
  // 除 \# 外的转义先还原，字面符号才能按网页规则充当分隔符
  const visible = value.replace(/[-]/g, (char) => (char === ESCAPED_HASH ? char : restoreEscapes(char)));
  const tagCls = cls ? `${cls} tag` : "tag";
  let html = "";
  let last = 0;
  for (const match of visible.matchAll(TAG)) {
    const start = match.index + match[1].length;
    if (start > last) html += span(cls, visible.slice(last, start));
    html += span(tagCls, match[2]);
    last = start + match[2].length;
  }
  return last < visible.length ? html + span(cls, visible.slice(last)) : html;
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
  const date = new Date(year!, month! - 1, day!, hour, minute);
  if (date.getMonth() !== month! - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) {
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

// 格式可以嵌套，叠加的格式合并成幕布的多 class span；代码内部不再解析
const INLINE = new RegExp([
  /`([^`]+)`/.source, // 1 代码
  /\[=(.+?)=\]/.source, // 2 挖空
  /\*\*\*([^*\s](?:.*?[^*\s])??)\*\*\*/.source, // 3 粗斜体，须在加粗前面，否则 ***x*** 会被拆错；?? 惰性，否则会吞到下一段粗斜体
  /\*\*(.+?)\*\*/.source, // 4 加粗
  /~~(.+?)~~/.source, // 5 删除线
  /==(.+?)==/.source, // 6 高亮
  /<u>(.+?)<\/u>/.source, // 7 下划线
  /\*([^*\s](?:[^*]*[^*\s])?)\*/.source, // 8 斜体，星号内侧不能是空白，避免误伤「a * b * c」
  /\[\[(.+?)\]\]/.source, // 9 关联
  /\[([^\]]+)\]\(([^)\s]+)\)/.source, // 10 链接文字, 11 网址
  /\{(?<color>red|yellow|green|blue|purple)\}(.+?)\{\/\k<color>\}/.source, // 12 颜色, 13 文字
  /\{bg-(?<bg>yellow|red|grey|olive|blue|pink|cyan)\}(.+?)\{\/bg-\k<bg>\}/.source, // 14 背景色, 15 文字
].join("|"), "gs"); // s：格式可以跨换行，网页里给多行描述加粗就是这样存的

const CLASSES = [, "codespan", "mask", "bold italic", "bold", "strikethrough", "highlight-yellow", "underline", "italic"];

export function renderRichText(raw: string, resolveMention: (label: string) => MentionTarget): string {
  return renderInline(hideEscapes(raw), [], resolveMention) || "<span></span>";
}

function renderInline(source: string, classes: string[], resolveMention: (label: string) => MentionTarget): string {
  const wrap = (value: string) => textWithTags(classes.join(" "), value);
  const nested = (value: string, cls: string) => renderInline(value, [...classes, cls], resolveMention);
  let html = "";
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    if (match.index > last) html += wrap(source.slice(last, match.index));
    last = match.index + match[0].length;
    const styled = CLASSES.findIndex((_, group) => group > 0 && match[group] !== undefined);
    if (styled === 1) {
      html += span([...classes, "codespan"].join(" "), match[1]);
    } else if (styled > 0) {
      html += nested(match[styled], CLASSES[styled]!);
    } else if (match[9] !== undefined) {
      // 外层格式合进 class，与幕布网页加粗关联、链接后保存的一致（如 bold node-mention）
      const { docId, nodeId, label } = resolveMention(restoreEscapes(match[9]));
      const dataText = encodeURIComponent(JSON.stringify([{ type: 1, text: label, style: {} }]));
      html += `<span class="${[...classes, "node-mention"].join(" ")}" id="${randomId()}" spellcheck="false" contenteditable="false" `
        + `data-doc="${escapeAttr(docId)}" data-node="${escapeAttr(nodeId)}" data-text="${dataText}"><span>${plain(label)}</span></span>`;
    } else if (match[10] !== undefined) {
      if (!/^https?:\/\//i.test(match[11])) throw new Error(`链接只支持 http(s) 网址：${restoreEscapes(match[11])}`);
      html += `<a class="${[...classes, "content-link"].join(" ")}" data-id="${randomId()}" target="_blank" spellcheck="false" rel="noreferrer" `
        + `href="${escapeAttr(match[11])}"><span class="content-link-text">${plain(match[10])}</span></a>`;
    } else if (match[12] !== undefined) {
      html += nested(match[13], `text-color-${match[12]}`);
    } else {
      html += nested(match[15], `highlight-${match[14]}`);
    }
  }
  if (last < source.length) html += wrap(source.slice(last));
  return html;
}
