/**
 * demo（无 key）剧本不得把书名/章节标题当台词念（2026-10-21 实测缺陷）。
 *
 * 现场（内置示例小说《星陨之城的守夜人》）：
 *   intro:第一章 黄昏的城门 …;                ← 标题卡（正确）
 *   ; ---- 场景：星陨之城的守夜人（ ）----      ← 用书名开了一个空 location 的假场景
 *   :【第一章 黄昏的城门】;                    ← 章节名被念一遍
 *   :星陨之城的守夜人;                         ← 书名被念一遍
 *
 * 真实 LLM 管线不会出现（剧本由模型产出）；受影响的是「零配置第一印象」。
 */
import { splitChapters } from "../src/core/chapters";
import { demoExtract } from "../src/core/extract";
import { demoScriptAll } from "../src/core/script";
import { renderChapter } from "../src/core/render";
import { DEMO_NOVEL } from "../src/core/demoNovel";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const TITLE = "星陨之城的守夜人";
const chapters = splitChapters(DEMO_NOVEL, TITLE);
const cards = demoExtract(DEMO_NOVEL, TITLE);
const scripts = demoScriptAll(chapters, cards);
const assets = { bg: {}, cg: {}, figure: {}, item: {}, vocal: {} };
const opts = { characters: cards.characters, items: cards.items, assets };

assert(scripts.length > 0, "demo 剧本应至少产出一章");

const rendered = scripts.map((s) => renderChapter(s, opts, scripts.length));

// 1) 书名不得作为台词出现（`:` 开头且内容就是书名）
for (const txt of rendered) {
  const badTitle = new RegExp(`^:${TITLE};`, "m");
  assert(!badTitle.test(txt), "书名被当成了旁白台词");
}

// 2) 章节标题不得作为台词出现（`：【第N章 …】` 或 `:第N章 …;`）
for (const txt of rendered) {
  const badHeading = /^:【?第[一二三四五六七八九十百零〇两\d]+[章节回卷]/m;
  assert(!badHeading.test(txt), "章节标题被当成了旁白台词（应只出现在 label:/intro: 里）");
}

// 3) 场景注释里不得出现空的「（ ）」
for (const txt of rendered) {
  assert(!/场景：.*（\s*）/.test(txt), "场景注释出现空括号（atmosphere/time 都为空时应省略）");
}

// 4) 第一章的第一句台词必须是正文首句
{
  const first = rendered[0];
  const lines = first.split("\n").filter((l) => l.startsWith(":"));
  assert(lines.length > 0, "第一章应有台词行");
  const firstLine = lines[0];
  assert(
    firstLine.includes("黄昏时分") || firstLine.includes("暮色") || firstLine.includes("守夜人林澈"),
    `第一章第一句应是正文，实际是：${firstLine.slice(0, 40)}`,
  );
}

// 5) 章节标题卡仍在（intro 不能被误删）
assert(rendered[0].includes("intro:第一章 黄昏的城门"), "章节标题卡（intro）应保留");

// 6) 每章都还能产出场景（不能因为过滤标题而把正文也过滤掉）
for (const [i, s] of scripts.entries()) {
  assert(s.scenes.length > 0, `第 ${i + 1} 章不应变成 0 场景`);
  const lineCount = s.scenes.reduce((n, sc) => n + sc.lines.length, 0);
  assert(lineCount > 0, `第 ${i + 1} 章不应变成 0 台词`);
}

console.log(`unit-demo-headings: OK（${scripts.length} 章 / 6 组断言全部通过）`);
