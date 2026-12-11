const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const escapeCell = (text: string) => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);

export class TableError extends Error {}

function tableError(): Error {
  return new TableError("幕布表格结构无效，无法在保留所有单元格的情况下转换");
}

function validateRows(rows: string[][]): void {
  const width = rows[0]?.length;
  if (!width || rows.some((row) => row.length !== width)) throw tableError();
}

export function renderTable(rows: string[][]): string {
  validateRows(rows);
  const rowHtml = rows.map((row, y) => {
    const tag = y === 0 ? "th" : "td";
    const cells = row.map((cell, x) => {
      const columnControl = y === 0 ? `<div class="column-select-btn" data-col="${x}" title="选择此列" contenteditable="false"></div>` : "";
      const rowControl = x === 0 ? `<div class="row-select-btn" data-row="${y}" title="选择此行" contenteditable="false"></div>` : "";
      return `<${tag} tabindex="0" contenteditable="false">${columnControl}${rowControl}`
        + `<span class="edit-area" contenteditable="true">${escapeCell(cell.replace(/\r\n?/g, "\n")).replaceAll("\n", "<br>")}</span></${tag}>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  return '<div class="table-container"><table class="auto-table" border="1" cellspacing="0" style="border-collapse: collapse;">'
    + `<thead>${rowHtml[0]}</thead><tbody>${rowHtml.slice(1).join("")}</tbody></table></div>`;
}

const hasClass = (attributes: string, name: string) =>
  attributes.match(/(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.slice(1).some((classes) => classes?.split(/\s+/).includes(name));

export function isTable(html: string | undefined): boolean {
  const root = html?.match(/^\s*<div\b([^>]*)>/i);
  return Boolean(root && hasClass(root[1], "table-container"));
}

function readParts(source: string, pattern: RegExp): RegExpMatchArray[] {
  const parts: RegExpMatchArray[] = [];
  let end = 0;
  for (const match of source.matchAll(pattern)) {
    if (source.slice(end, match.index).trim()) throw tableError();
    end = match.index! + match[0].length;
    parts.push(match);
  }
  if (source.slice(end).trim()) throw tableError();
  return parts;
}

function readCell(html: string): string {
  const content = html.replace(/^\s*(?:<div\b[^>]*\bclass=["'](?:column|row)-select-btn["'][^>]*>\s*<\/div>\s*)*/i, "");
  const area = content.match(/^<span\b([^>]*)>([\s\S]*)<\/span>\s*$/i);
  if (!area || !hasClass(area[1], "edit-area")) throw tableError();
  return area[2]
    .replace(/(<(?:div|p)\b[^>]*>)<br\s*\/?>(?=<\/(?:div|p)>)/gi, "$1")
    .replace(/^<(?:div|p)\b[^>]*>|<\/(?:div|p)>$/gi, "")
    .replace(/<\/(?:div|p)>[\t ]*<(?:div|p)\b[^>]*>|<\/?(?:div|p)\b[^>]*>/gi, "\n")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z][a-z0-9]*));/gi, (match, decimal, hex, name) => {
      if (name) return Object.hasOwn(entities, name) ? entities[name] : match;
      const point = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
      return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
    });
}

// shortcut: 只读取幕布原生表格的规则网格，遇到跨行、跨列或不同结构时显式报错。
export function readTable(html: string | undefined): string[][] | undefined {
  if (!html || !isTable(html)) return undefined;
  const table = html.match(/^\s*<div\b[^>]*>\s*<table\b([^>]*)>([\s\S]*)<\/table>\s*<\/div>\s*$/i);
  if (!table || !hasClass(table[1], "auto-table")) throw tableError();
  const sections = readParts(table[2], /<(thead|tbody)\b[^>]*>([\s\S]*?)<\/\1>/gi);
  if (sections.length !== 2 || sections[0][1].toLowerCase() !== "thead" || sections[1][1].toLowerCase() !== "tbody") throw tableError();
  const headers = readParts(sections[0][2], /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
  if (headers.length !== 1) throw tableError();
  const data = readParts(sections[1][2], /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
  const rows = [...headers, ...data].map((row, index) => readParts(row[1], /<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi).map((cell) => {
    if (cell[1].toLowerCase() !== (index === 0 ? "th" : "td") || /\b(?:rowspan|colspan)\s*=/i.test(cell[2])) throw tableError();
    return readCell(cell[3]);
  }));
  validateRows(rows);
  return rows;
}
