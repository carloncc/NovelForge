import { extractJson, sliceFirstJsonObject } from "../src/api/openaiCompatible";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const obj = `{"imagePrompt": "silver hair girl", "threeViewPrompt": "turnaround"}`;
  // 用户真实故障：JSON 后跟一段中文闲聊，以前报 Unexpected non-whitespace character after JSON
  const withTrailing = `${obj}\n希望这个描述对你有帮助！继续加油哦。`;
  assert(sliceFirstJsonObject(withTrailing) === obj, "应只切出完整对象，不带尾巴");
  assert((extractJson(withTrailing) as { imagePrompt: string }).imagePrompt === "silver hair girl", "带尾巴应解析成功");

  // 前导闲聊 + fence 包裹
  const fenced = `好的，这是你要的设定：\n\`\`\`json\n${obj}\n\`\`\`\n拿去用吧！`;
  assert((extractJson(fenced) as { threeViewPrompt: string }).threeViewPrompt === "turnaround", "fence 包裹应解析成功");

  // 字符串里的大括号不能干扰平衡（prompt 文本里常有 {} 示例）
  const tricky = `{"a": "x { y } z", "b": {"c": 1}} 尾巴`;
  assert(sliceFirstJsonObject(tricky) === `{"a": "x { y } z", "b": {"c": 1}}`, "字符串内括号不应计入深度");

  // 两个对象连发：取首个完整对象
  const two = `${obj} 另外：{"note": 1}`;
  assert(sliceFirstJsonObject(two) === obj, "应取首个完整对象");

  // 坏输入：无花括号 / 被截断
  assert(sliceFirstJsonObject("纯文字没有括号") === null, "无对象应返回 null");
  assert(sliceFirstJsonObject('{"a": 1, "b":') === null, "截断对象应返回 null");
  let threw = false;
  try {
    extractJson("纯文字没有括号");
  } catch {
    threw = true;
  }
  assert(threw, "无对象应抛错");

  // 尾随逗号修复仍有效
  assert((extractJson('{"a": 1,}') as { a: number }).a === 1, "尾随逗号应被修复");

  // 推理模型把思考混在正文：成对 <think> 块应整块剥离后再解析
  const withThink = `<think>\n用户要剧本 JSON，先想想结构……也许 {"scenes": []} 这样组织\n</think>\n${obj}`;
  assert((extractJson(withThink) as { imagePrompt: string }).imagePrompt === "silver hair girl", "成对 <think> 块应剥离后解析");

  // 未闭合 <think>（响应被截断在思考里）：其后无正文，应整体剪掉
  let threwThink = false;
  try {
    extractJson(`<think>只有思考没有闭合 ${obj}`);
  } catch {
    threwThink = true;
  }
  assert(threwThink, "未闭合 <think> 应视作无正文并抛错");

  // 思考里带半截 JSON 片段 + 真 JSON 在末尾：首个对象路径会切错，末位扫描应兜住
  const mixedFragments = `先想想：我需要输出 {"scenes": [{"lines": [{"text": "示例"}]  这种结构\n好了，正式输出：\n{"imagePrompt": "silver hair girl", "threeViewPrompt": "turnaround"}`;
  assert((extractJson(mixedFragments) as { imagePrompt: string }).imagePrompt === "silver hair girl", "思考含半截片段时应回退末位对象");

  console.log("=== json extract tests passed ===");
}

main().catch((error) => {
  console.error("unit-json-extract failed:", error);
  process.exit(1);
});
