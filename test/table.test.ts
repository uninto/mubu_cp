import assert from "node:assert/strict";
import { test } from "node:test";
import { isTable, readTable, renderTable } from "../src/table.ts";

const fixture = '<div class="table-container"><table class="auto-table" border="1" cellspacing="0" style="border-collapse: collapse;">'
  + '<thead><tr><th tabindex="0" contenteditable="false"><div class="column-select-btn" data-col="0" title="选择此列" contenteditable="false"></div>'
  + '<div class="row-select-btn" data-row="0" title="选择此行" contenteditable="false"></div><span class="edit-area" contenteditable="true">路段</span></th></tr></thead>'
  + '<tbody><tr><td tabindex="0" contenteditable="false"><div class="row-select-btn" data-row="1" title="选择此行" contenteditable="false"></div>'
  + '<span class="edit-area" contenteditable="true">木栈道</span></td></tr></tbody></table></div>';

test("按幕布的结构渲染和回读原生表格", () => {
  const cells = [["路段"], ["木栈道"]];
  assert.equal(isTable(fixture), true);
  assert.equal(renderTable(cells), fixture);
  assert.deepEqual(readTable(fixture), cells);
});

test("保留空单元格、换行和字面 HTML", () => {
  const cells = [["", "距离"], ["<img src=x> &amp;", "早\n晚"], ["", ""]];
  const html = renderTable(cells);
  assert.doesNotMatch(html, /<img/);
  assert.deepEqual(readTable(html), cells);
  const edited = fixture.replace("木栈道", "甲&nbsp;<strong>乙</strong><br>丙&#x1f333; &lt;&gt;");
  assert.deepEqual(readTable(edited), [["路段"], ["甲 乙\n丙🌳 <>"]]);
});

test("编辑区文字和块元素之间保留行边界，空白块不多出一行", () => {
  for (const [html, text] of [
    ["甲<div>乙</div><div>丙</div>", "甲\n乙\n丙"],
    ["甲<p>乙</p>丙", "甲\n乙\n丙"],
    ["<div>甲</div><div><br></div><div>乙</div>", "甲\n\n乙"],
  ]) assert.equal(readTable(fixture.replace("木栈道", html))?.[1][0], text);
});

test("普通节点直接通过，损坏和不规则表格明确报错", () => {
  assert.equal(isTable('<span>表格</span>'), false);
  assert.equal(readTable('<span>表格</span>'), undefined);
  assert.throws(() => readTable(fixture.replace("</td>", "")), /幕布表格/);
  assert.throws(() => readTable(fixture.replace("</table>", "")), /幕布表格/);
  assert.throws(() => readTable(fixture.replace("</tr></tbody>", '<td>丢失的单元格</td></tr></tbody>')), /幕布表格/);
  assert.throws(() => renderTable([["甲", "乙"], ["丙"]]), /幕布表格/);
});
