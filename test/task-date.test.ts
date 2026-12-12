import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRichPrefix, taskDate } from "../src/rich.ts";
import { docToMarkdown } from "../src/markdown.ts";

// 日期按本机时区解释；固定时区让期望值与幕布网页（东八区）实际保存的数据一致
process.env.TZ = "Asia/Shanghai";

// 幕布网页设「今天 22:30、提前 5 分钟提醒」后实际保存的节点字段
const WEB_SAVED = { deadline: 1796999400, remindAt: 1796999100, deadlineType: "datetime", remindType: "before_5_min" };

test("{due} {remind} 开头标记与其他标记任意组合", () => {
  assert.deepEqual(parseRichPrefix("[ ] {due:2026-12-11 22:30} {remind:before_5_min} 日期提醒"),
    { text: "日期提醒", taskStatus: 1, due: "2026-12-11 22:30", remind: "before_5_min" });
});

test("带时间的日期换算结果与网页保存的一致", () => {
  assert.deepEqual(taskDate({ due: "2026-12-11 22:30", remind: "before_5_min" }), WEB_SAVED);
});

test("只有日期：deadline 是当天 00:00，提醒在提前若干天的 09:00，不写提醒则为 0", () => {
  const midnight = new Date(2026, 11, 11).getTime() / 1000;
  assert.deepEqual(taskDate({ due: "2026-12-11" }), { deadline: midnight, remindAt: 0, deadlineType: "date", remindType: "" });
  assert.equal(taskDate({ due: "2026-12-11", remind: "day_09_00" })!.remindAt, midnight + 9 * 3600);
  assert.equal(taskDate({ due: "2026-12-11", remind: "before_1_day_09_00" })!.remindAt, midnight - 15 * 3600);
});

test("非法日期与不匹配的提醒类型报错", () => {
  assert.equal(taskDate({}), undefined);
  assert.throws(() => taskDate({ due: "2026-02-30" }), /日期不存在/);
  assert.throws(() => taskDate({ due: "2026-12-11 24:00" }), /日期不存在/);
  assert.throws(() => taskDate({ due: "明天" }), /日期格式/);
  assert.throws(() => taskDate({ due: "2026-12-11", remind: "before_5_min" }), /只有日期/);
  assert.throws(() => taskDate({ due: "2026-12-11 08:00", remind: "constructor" }), /带时间/);
  assert.throws(() => taskDate({ remind: "before_5_min" }), /必须和 \{due/);
});

test("日期留空或时间戳恰好等于幕布的未设置值时不能静默清掉日期或提醒", () => {
  assert.throws(() => taskDate(parseRichPrefix("{due: } 周报")), /日期格式/);
  assert.throws(() => taskDate({ due: "1970-01-01 08:00" }), /截止时间/);
  assert.throws(() => taskDate({ due: "1970-01-01 08:05", remind: "before_5_min" }), /提醒时间/);
});

test("四位年份原样保存，包括 100 年以前的闰日", () => {
  const date = new Date(taskDate({ due: "0004-02-29" })!.deadline * 1000);
  assert.deepEqual([date.getFullYear(), date.getMonth(), date.getDate()], [4, 1, 29]);
  assert.throws(() => taskDate({ due: "0042-02-29" }), /日期不存在/);
});

test("读出：待办上的日期提醒输出成写入语法，非待办不输出", () => {
  const nodes = [
    { text: "<span>日期提醒</span>", taskStatus: 1, ...WEB_SAVED },
    { text: "<span>整天</span>", taskStatus: 2, deadline: new Date(2026, 0, 31).getTime() / 1000, remindAt: 0, deadlineType: "date", remindType: "" },
    { text: "<span>非待办</span>", taskStatus: 0, ...WEB_SAVED },
  ];
  assert.equal(docToMarkdown("T", nodes),
    "# T\n\n## [ ] {due:2026-12-11 22:30} {remind:before_5_min} 日期提醒\n## [x] {due:2026-01-31} 整天\n## 非待办\n");
});
