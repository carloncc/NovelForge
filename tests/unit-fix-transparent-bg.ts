/**
 * 透明底专用路径（gpt-image 系模型侧透明背景）回归。
 *
 * 背景：gpt-image 系列走 /v1/images/generations 支持 `background: "transparent"`（需 output_format=png），
 * 模型直接产出带 alpha 的 PNG——比「绿幕 + 本地色度键」干净（无绿边、无发丝缝隙残留）且省一次本地抠图。
 * 旧实现全库没有任何 `background:` 请求参数，所有立绘一律强制绿幕 + 本地抠图。
 *
 * 本文件覆盖五件事：
 *  ① 能力标记（模板声明 supportsTransparentBackground，默认不声明=不支持）；
 *  ② 请求体真的带 background/output_format（经 requestMap 的 $background/$outputFormat，不硬编码在 universal.ts）；
 *  ③ 透明模式下提示词不再拼绿幕后缀、负面词剔掉「排除纯色背景」；
 *  ④ 回执校验 + 自动回退：返回图没有 alpha → warn 一次 + 回退绿幕 + 既有色度键抠图，且该线路本次运行不再试；
 *  ⑤ 已带透明底时跳过本地抠图；非透明模型/开关关闭时行为逐字不变。
 */
import { zlibSync } from "fflate";
import {
  DEFAULT_NEGATIVE,
  buildImageTasks,
  cachedImageMetaMatches,
  expectedImageMetaForTask,
  imageMetaMatches,
  resetTransparentBackgroundLines,
  resolveTransparentBackground,
  runImageTask,
  shouldUseTransparentBackground,
  stripTransparentConflictingNegative,
  transparentBackgroundRejected,
} from "../src/core/images";
import { buildRequestBody } from "../src/api/universal";
import { checkCustomTemplate, getTemplate, templatesForCapability } from "../src/api/templates";
import { generateImage } from "../src/api/openaiCompatible";
import { pngAlphaStats, TRANSPARENT_ALPHA_MIN_RATIO, transparentBackgroundIgnored } from "../src/utils/pngAlpha";
import { configState } from "../src/stores/config";
import { tauri } from "../src/utils/tauri";
import type { ApiConfig, CharacterCard, ExtractionResult, ImageTask } from "../src/core/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const ROOT = `${process.cwd().replace(/\\/g, "/")}/tests/.tmp-fix-transparent-bg`;

/* ==================== 真实 PNG 构造（供 alpha 探针吃真字节） ==================== */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  out.set(typeBytes, 4);
  out.set(payload, 8);
  const crcData = new Uint8Array(typeBytes.length + payload.length);
  crcData.set(typeBytes, 0);
  crcData.set(payload, typeBytes.length);
  view.setUint32(8 + payload.length, crc32(crcData));
  return out;
}

/** 造一张真实 PNG（8bit 非隔行）：colorType 6=RGBA / 2=RGB */
function makePng(
  width: number,
  height: number,
  colorType: 2 | 6,
  pixel: (x: number, y: number) => [number, number, number, number],
): Uint8Array {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const p = y * (stride + 1) + 1 + x * bpp;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      if (bpp === 4) raw[p + 3] = a;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibSync(raw, { level: 6 })),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 透明底立绘：四周 5px 透明边 + 中间不透明主体（透明占比 19%） */
function transparentSpritePng(): string {
  const bytes = makePng(100, 100, 6, (x, y) =>
    x < 5 || y < 5 || x >= 95 || y >= 95 ? [0, 0, 0, 0] : [200, 120, 80, 255]);
  return Buffer.from(bytes).toString("base64");
}

/** 不透明 RGBA（模型给了 alpha 通道但背景没透明）：alpha 恒 255 */
function opaqueRgbaPng(): string {
  return Buffer.from(makePng(100, 100, 6, () => [255, 255, 255, 255])).toString("base64");
}

/** 无 alpha 通道的 RGB（线路完全忽略了 background 参数） */
function opaqueRgbPng(): string {
  return Buffer.from(makePng(64, 64, 2, () => [0, 255, 0, 255])).toString("base64");
}

/* ==================== 测试夹具 ==================== */

function imageCfg(over: Partial<ApiConfig> = {}): ApiConfig {
  return {
    id: "img",
    name: "图像",
    baseUrl: "https://image.fushengyunsuan.cn/v1",
    apiKey: "test-key",
    model: "gpt-image-2",
    adapter: "openai-image",
    ...over,
  };
}

function card(id: string, imagePrompt: string): CharacterCard {
  return {
    id,
    name: id,
    appearance: "",
    clothing: "",
    personality: "",
    voiceDesc: "",
    imagePrompt,
    color: "#fff",
  };
}

const cards: ExtractionResult = {
  title: "t",
  characters: [card("shenyan", "anime boy, short black hair, grey coat, determined eyes")],
  scenes: [],
  items: [{ id: "gear", name: "齿轮", appearance: "brass gear", note: "", imagePrompt: "a brass gear, steampunk" }],
};

/** 真实构建出的立绘任务（不带 refFromTask，避免依赖三视图成品） */
function figureTask(): ImageTask {
  const tasks = buildImageTasks([], cards, { styleAnchor: false, detail: "core", threeView: false, actions: false });
  const task = tasks.find((t) => t.kind === "figure" && t.id === "shenyan");
  assert(task, "构建期应产出沈岩的立绘任务");
  return task;
}

function itemTask(): ImageTask {
  const tasks = buildImageTasks([], cards, { styleAnchor: false, detail: "core", threeView: false, actions: false });
  const task = tasks.find((t) => t.kind === "item");
  assert(task, "构建期应产出物品任务");
  return task;
}

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function jsonResponse(payload: unknown): { status: number; bodyBase64: string; contentType: string; headers: Record<string, string> } {
  return {
    status: 200,
    bodyBase64: Buffer.from(JSON.stringify(payload)).toString("base64"),
    contentType: "application/json",
    headers: {},
  };
}

/** 图像请求的假线路：按顺序返回给定的 b64 PNG，并记录每次请求体 */
function stubImageHttp(pngs: string[]): { requests: CapturedRequest[]; restore: () => void } {
  const requests: CapturedRequest[] = [];
  const original = tauri.http;
  tauri.http = (async (args: { url: string; body?: string }) => {
    const body = JSON.parse(args.body ?? "{}") as Record<string, unknown>;
    requests.push({ url: args.url, body });
    const png = pngs[Math.min(requests.length - 1, pngs.length - 1)];
    return jsonResponse({ data: [{ b64_json: png }] });
  }) as unknown as typeof tauri.http;
  return { requests, restore: () => { tauri.http = original; } };
}

function setCutout(mode: "ai" | "chroma" | "off", transparentBackground: boolean): void {
  configState.cutout = { mode, modelId: "isnet-anime", transparentBackground };
}

/* ==================== ① 能力标记 ==================== */

function testCapabilityFlag(): void {
  const openai = getTemplate("openai-image");
  assert(openai, "openai-image 预设模板应存在");
  assert(openai!.supportsTransparentBackground === true, "openai-image 模板应声明 supportsTransparentBackground（gpt-image 系官方支持）");
  for (const tpl of templatesForCapability("image")) {
    if (tpl.id === "openai-image") continue;
    assert(
      tpl.supportsTransparentBackground !== true,
      `模板 ${tpl.id} 不应声明支持透明底（默认不打开，只有确实支持的才开）`,
    );
  }
  // 自定义模板也能声明（顶层键白名单必须放行，否则用户自建线路无法开启该能力）
  const custom = checkCustomTemplate(JSON.stringify({
    id: "x", name: "x", capability: "image", mode: "sync", endpoint: "/v1/images/generations",
    requestMap: { prompt: "$prompt", background: "$background" },
    response: { path: "data", encoding: "base64" },
    supportsTransparentBackground: true,
  }));
  assert(custom.ok, "自定义模板应接受 supportsTransparentBackground 顶层键");
  assert(custom.ok && custom.template.supportsTransparentBackground === true, "自定义模板的透明底声明应被解析出来");

  // 四条件与运算（纯函数）：任一不满足都不走透明底
  const base = { hasTransparentPrompt: true, settingEnabled: true, templateSupports: true, lineRejected: false };
  assert(shouldUseTransparentBackground(base), "四条件齐备时应走透明底");
  assert(!shouldUseTransparentBackground({ ...base, hasTransparentPrompt: false }), "任务没有透明底版提示词时不得走透明底");
  assert(!shouldUseTransparentBackground({ ...base, settingEnabled: false }), "用户开关关闭时不得走透明底（默认关闭）");
  assert(!shouldUseTransparentBackground({ ...base, templateSupports: false }), "模板没声明支持时不得走透明底");
  assert(!shouldUseTransparentBackground({ ...base, lineRejected: true }), "线路已被实测否决时不得再走透明底");
}

/* ==================== ② 请求参数（模板 requestMap + 真实请求体） ==================== */

async function testRequestBody(): Promise<void> {
  const tpl = getTemplate("openai-image")!;
  const vars = {
    model: "gpt-image-2", prompt: "p", count: 1, sizeOpenAI: "1024x1024", seed: undefined,
    background: "transparent", outputFormat: "png",
  };
  const on = JSON.parse(JSON.stringify(buildRequestBody(tpl, vars))) as Record<string, unknown>;
  assert(on.background === "transparent", "透明模式下请求体必须带 background=transparent");
  assert(on.output_format === "png", "透明模式下必须带 output_format=png（官方要求 background=transparent 时输出 PNG/WebP）");

  // 不请求透明底时不得出现这两个键（否则智谱 CogView 这类兼容线路会 400）
  const off = JSON.stringify(buildRequestBody(tpl, { ...vars, background: undefined, outputFormat: undefined }));
  assert(!off.includes("background"), `未请求透明底时请求体不得含 background：${off}`);
  assert(!off.includes("output_format"), `未请求透明底时请求体不得含 output_format：${off}`);

  // 真实链路：generateImage(transparentBackground:true) → tauri.http 的请求体
  const stub = stubImageHttp([transparentSpritePng()]);
  try {
    await generateImage(imageCfg(), "a boy on a transparent background", { transparentBackground: true, size: "1024x1024" });
    assert(stub.requests.length === 1, "应只发一次图像请求");
    const body = stub.requests[0].body;
    assert(body.background === "transparent", "generateImage 必须把 background 透传到请求体");
    assert(body.output_format === "png", "generateImage 必须把 output_format 透传到请求体");
    assert(body.response_format === "b64_json", "原有字段不得被透明底改动破坏");
  } finally {
    stub.restore();
  }

  // 模板没声明支持时：即使调用方要求，也不得带参数
  const stub2 = stubImageHttp([transparentSpritePng()]);
  try {
    await generateImage(imageCfg({ adapter: "siliconflow-image", model: "Qwen/Qwen-Image" }), "x", { transparentBackground: true });
    const body = stub2.requests[0].body;
    assert(!("background" in body) && !("output_format" in body), "模板未声明支持时不得带 background/output_format");
  } finally {
    stub2.restore();
  }
}

/* ==================== ③ 提示词：绿幕 vs 透明底 ==================== */

function testPrompts(): void {
  const figure = figureTask();
  assert(figure.transparentPrompt, "立绘任务必须带透明底版提示词");
  assert(figure.prompt.includes("solid chroma key green"), "绿幕版提示词逐字不变（默认路径零影响）");
  assert(!figure.prompt.includes("fully transparent background"), "绿幕版不得出现透明底措辞");
  assert(figure.transparentPrompt!.includes("isolated subject"), "透明底版必须要求 isolated subject");
  assert(figure.transparentPrompt!.includes("fully transparent background"), "透明底版必须要求 fully transparent background");
  assert(figure.transparentPrompt!.includes("no background elements"), "透明底版必须要求 no background elements");
  for (const green of ["chroma key", "#00FF00", "solid chroma key green background", "no white, no black, no gray"]) {
    assert(!figure.transparentPrompt!.includes(green), `透明底版不得再拼绿幕措辞：${green}`);
  }
  // 主体描述必须逐字保留（两份提示词只差背景段）
  const head = figure.prompt.split(", solid chroma key green")[0];
  assert(figure.transparentPrompt!.startsWith(head), "两份提示词的主体描述必须完全一致，只换背景段");

  const item = itemTask();
  assert(item.transparentPrompt, "物品任务必须带透明底版提示词");
  assert(!item.transparentPrompt!.includes("chroma key"), "物品透明底版不得再拼绿幕措辞");
  assert(item.transparentPrompt!.includes("fully transparent background"), "物品透明底版必须要求透明背景");

  // 三视图/角色基准图同样有两份（绿幕 → 透明底）
  const tasks = buildImageTasks([], cards, { styleAnchor: false, detail: "core", actions: false });
  const threeview = tasks.find((t) => t.kind === "threeview");
  assert(threeview?.transparentPrompt, "三视图任务必须带透明底版提示词");
  assert(threeview!.prompt.includes("solid chroma key green"), "三视图绿幕版不变");
  assert(!threeview!.transparentPrompt!.includes("chroma key"), "三视图透明底版不得再拼绿幕措辞");

  // 背景/CG 不需要透明底：不得带 transparentPrompt（否则会在无关任务上误发透明参数）
  for (const t of tasks) {
    if (t.kind === "background" || t.kind === "cg" || t.kind === "anchor" || t.kind === "shot") {
      assert(!t.transparentPrompt, `${t.kind}:${t.id} 不应带透明底版提示词`);
    }
  }
}

function testNegativePrompt(): void {
  const stripped = stripTransparentConflictingNegative(DEFAULT_NEGATIVE);
  assert(stripped, "剔除冲突词后负面词不应为空");
  for (const bad of ["plain background", "solid color background", "white background", "black background", "gray background", "gradient background", "empty background", "dark background"]) {
    assert(!stripped!.includes(bad), `透明底模式下负面词不得再排除纯色背景：${bad}`);
  }
  for (const keep of ["lowres", "bad anatomy", "watermark", "scenery"]) {
    assert(stripped!.includes(keep), `无关负面词必须保留：${keep}`);
  }
  assert(!stripped!.includes(",,"), "剔除后不得留下连续逗号");
  assert(stripTransparentConflictingNegative(undefined) === undefined, "空负面词保持 undefined");
  assert(stripTransparentConflictingNegative("blurry, text") === "blurry, text", "不含冲突词时逐字不变");
}

/* ==================== ④ alpha 探针 ==================== */

function testAlphaProbe(): void {
  const transparent = pngAlphaStats(transparentSpritePng());
  assert(transparent.colorType === 6, `真透明底应解析出 IHDR 颜色类型 6（RGBA），实际 ${transparent.colorType}`);
  assert(transparent.hasAlphaChannel, "RGBA 应判定为带 alpha 通道");
  assert(transparent.decoded, "8bit 非隔行 PNG 应能逐像素解码");
  assert(
    Math.abs((transparent.translucentRatio ?? 0) - 0.19) < 0.005,
    `透明像素占比应约 19%，实际 ${transparent.translucentRatio}`,
  );
  assert(!transparentBackgroundIgnored(transparent), "带真实透明像素的图不得判为「线路忽略了透明底」");

  const rgbaOpaque = pngAlphaStats(opaqueRgbaPng());
  assert(rgbaOpaque.colorType === 6 && rgbaOpaque.translucentRatio === 0, "alpha 全不透明的 RGBA 比例应为 0");
  assert(transparentBackgroundIgnored(rgbaOpaque), "有 alpha 通道但全不透明 → 必须判为忽略（回退绿幕）");

  const rgb = pngAlphaStats(opaqueRgbPng());
  assert(rgb.colorType === 2 && !rgb.hasAlphaChannel, "RGB 图应解析出颜色类型 2 且无 alpha 通道");
  assert(transparentBackgroundIgnored(rgb), "无 alpha 通道 → 必须判为忽略（回退绿幕）");

  const jpeg = pngAlphaStats(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64"));
  assert(jpeg.colorType === null, "非 PNG 产物应解析不出颜色类型");
  assert(transparentBackgroundIgnored(jpeg), "JPEG 等无 alpha 格式 → 必须判为忽略");

  // 阈值边界：恰好等于下限不判忽略，低于下限判忽略（1000×100 = 10 万像素，1% = 1000 像素）
  const below = pngAlphaStats(Buffer.from(makePng(1000, 100, 6, (x) => (x < 9 ? [0, 0, 0, 0] : [255, 255, 255, 255]))).toString("base64"));
  assert(Math.abs((below.translucentRatio ?? 0) - 0.009) < 1e-9, `900/100000 透明像素占比应为 0.009，实际 ${below.translucentRatio}`);
  assert(transparentBackgroundIgnored(below), "低于 1% 的透明像素应判为忽略");
  const at = pngAlphaStats(Buffer.from(makePng(1000, 100, 6, (x) => (x < 10 ? [0, 0, 0, 0] : [255, 255, 255, 255]))).toString("base64"));
  assert(Math.abs((at.translucentRatio ?? 0) - TRANSPARENT_ALPHA_MIN_RATIO) < 1e-9, `1000/100000 透明像素占比应为 ${TRANSPARENT_ALPHA_MIN_RATIO}，实际 ${at.translucentRatio}`);
  assert(!transparentBackgroundIgnored(at), `恰好 ${TRANSPARENT_ALPHA_MIN_RATIO} 的透明像素不得判为忽略`);
}

/* ==================== ⑤ 端到端：跳过抠图 / 回退绿幕 ==================== */

async function testSkipsCutoutWhenModelReturnsAlpha(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-alpha/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-alpha`).catch(() => {});
  const stub = stubImageHttp([transparentSpritePng()]);
  const logs: string[] = [];
  let cutoutCalls = 0;
  const originalHasTransparency = tauri.hasTransparency;
  const originalCutout = tauri.cutoutImage;
  tauri.hasTransparency = async () => true; // 真透明底：与 Tauri/Web 口径一致
  tauri.cutoutImage = async (b64: string) => { cutoutCalls++; return { dataB64: b64, method: "chroma" }; };
  try {
    const path = await runImageTask(imageCfg(), figureTask(), cacheRoot, (e) => logs.push(e.message), { force: true, outputDir: ROOT });
    assert(path, "透明底立绘应产出文件");
    assert(stub.requests.length === 1, "模型已给透明底时不得重画（只发一次请求）");
    const body = stub.requests[0].body;
    assert(body.background === "transparent", "透明模式请求体必须带 background");
    assert(body.output_format === "png", "透明模式请求体必须带 output_format=png");
    const prompt = String(body.prompt);
    assert(prompt.includes("fully transparent background"), "透明模式下发给模型的提示词必须是透明底版");
    assert(!prompt.includes("chroma key"), "透明模式下不得再拼绿幕后缀");
    assert(cutoutCalls === 0, "已带透明通道的图不得重复抠图");
    assert(logs.some((m) => m.includes("图片已带透明通道，跳过本地抠图")), `应记录跳过抠图：${logs.join(" | ")}`);
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    tauri.cutoutImage = originalCutout;
  }
}

async function testFallsBackToGreenScreenWhenLineIgnoresBackground(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-fallback/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-fallback`).catch(() => {});
  const cfg = imageCfg();
  // 第一次：线路忽略 background（返回 RGB 图）；第二次：回退重画的绿幕图
  const stub = stubImageHttp([opaqueRgbPng(), opaqueRgbPng()]);
  const logs: string[] = [];
  let cutoutCalls = 0;
  const originalHasTransparency = tauri.hasTransparency;
  const originalCutout = tauri.cutoutImage;
  tauri.hasTransparency = async () => false;
  tauri.cutoutImage = async (b64: string) => { cutoutCalls++; return { dataB64: b64, method: "chroma" }; };
  try {
    const path = await runImageTask(cfg, figureTask(), cacheRoot, (e) => logs.push(e.message), { force: true, outputDir: ROOT });
    assert(path, "回退后仍应产出文件");
    assert(stub.requests.length === 2, `忽略透明底时应自动回退重画一次，实际请求数 ${stub.requests.length}`);
    assert(stub.requests[0].body.background === "transparent", "第一次请求应带 background=transparent");
    assert(!("background" in stub.requests[1].body), "回退请求不得再带 background（该线路已实测不支持）");
    assert(String(stub.requests[1].body.prompt).includes("solid chroma key green"), "回退请求必须换成绿幕版提示词");
    assert(cutoutCalls === 1, `回退后必须复用既有抠图链路且只抠一次，实际 ${cutoutCalls} 次`);
    assert(
      logs.some((m) => m.includes("不支持透明底") && m.includes("回退绿幕")),
      `应 warn 一次说明该线路不支持透明底：${logs.join(" | ")}`,
    );
    assert(logs.filter((m) => m.includes("不支持透明底")).length === 1, "该告警只允许出现一次");
    assert(transparentBackgroundRejected(cfg), "被忽略过的线路应记入否决集合");
    assert(!resolveTransparentBackground(cfg, figureTask()), "否决后该线路本次运行不得再走透明底");

    // 同一线路的下一张：直接走绿幕，不再白试一次
    const stub2 = stubImageHttp([opaqueRgbPng()]);
    try {
      await runImageTask(cfg, figureTask(), cacheRoot, () => {}, { force: true, outputDir: ROOT });
      assert(stub2.requests.length === 1, "否决后每张图只应发一次请求");
      assert(!("background" in stub2.requests[0].body), "否决后不得再带 background");
      assert(String(stub2.requests[0].body.prompt).includes("solid chroma key green"), "否决后应走绿幕提示词");
    } finally {
      stub2.restore();
    }
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    tauri.cutoutImage = originalCutout;
    resetTransparentBackgroundLines();
  }
}

async function testUntouchedWhenModelOrSwitchNotEnabled(): Promise<void> {
  resetTransparentBackgroundLines();
  // 开关关闭：即使线路支持，也必须逐字走绿幕路径
  setCutout("chroma", false);
  const cacheRootOff = `${ROOT}/case-switch-off/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-switch-off`).catch(() => {});
  const stubOff = stubImageHttp([opaqueRgbPng()]);
  try {
    await runImageTask(imageCfg(), figureTask(), cacheRootOff, () => {}, { force: true, outputDir: ROOT });
    assert(stubOff.requests.length === 1, "开关关闭时只发一次请求");
    assert(!("background" in stubOff.requests[0].body), "开关关闭时不得带 background");
    assert(String(stubOff.requests[0].body.prompt).includes("solid chroma key green"), "开关关闭时提示词必须是绿幕版");
  } finally {
    stubOff.restore();
  }

  // 非透明模型（硅基流动模板）：开关打开也不得改变行为
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRootModel = `${ROOT}/case-model-unsupported/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-model-unsupported`).catch(() => {});
  const cfg = imageCfg({ adapter: "siliconflow-image", model: "Qwen/Qwen-Image", baseUrl: "https://api.siliconflow.cn/v1" });
  const stubModel = stubImageHttp([opaqueRgbPng()]);
  try {
    await runImageTask(cfg, figureTask(), cacheRootModel, () => {}, { force: true, outputDir: ROOT });
    assert(stubModel.requests.length === 1, "非透明模型只发一次请求");
    assert(!("background" in stubModel.requests[0].body), "非透明模型不得带 background");
    assert(String(stubModel.requests[0].body.prompt).includes("solid chroma key green"), "非透明模型仍是绿幕提示词");
    const negative = String(stubModel.requests[0].body.negative_prompt ?? "");
    assert(negative.includes("plain background"), "非透明模型的负面词逐字不变（未被透明底规则改动）");
    assert(!transparentBackgroundRejected(cfg), "非透明模型不应被记入否决集合（它根本没被请求过）");
  } finally {
    stubModel.restore();
  }
  setCutout("ai", false);
}

/**
 * 存量通道 `adapter` 是空串（仓库真实 config.json 的图像通道就是这样）：
 * 实际请求按协议兜底到 openai-image 模板，能力判定必须看到**同一个**模板，
 * 否则用户打开开关也永远不生效、且没有任何日志线索。
 */
async function testLegacyEmptyAdapterChannel(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-legacy-adapter/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-legacy-adapter`).catch(() => {});
  const cfg = imageCfg({ adapter: "", baseUrl: "https://image.fushengyunsuan.cn" });
  assert(
    resolveTransparentBackground(cfg, figureTask()),
    "adapter 为空串的存量通道也必须能走透明底（按协议兜底到 openai-image）",
  );
  const stub = stubImageHttp([transparentSpritePng()]);
  const originalHasTransparency = tauri.hasTransparency;
  tauri.hasTransparency = async () => true;
  try {
    await runImageTask(cfg, figureTask(), cacheRoot, () => {}, { force: true, outputDir: ROOT });
    assert(stub.requests[0].body.background === "transparent", "存量空 adapter 通道的请求体应带 background=transparent");
    assert(stub.requests[0].body.output_format === "png", "存量空 adapter 通道的请求体应带 output_format=png");
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    resetTransparentBackgroundLines();
    setCutout("ai", false);
  }
}

/** 自定义模板同样能声明支持 + 透明模式下负面词剔除「排除纯色背景」 */
async function testCustomTemplateNegativePrompt(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-custom/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-custom`).catch(() => {});
  const cfg = imageCfg({
    extra: {
      customTemplate: JSON.stringify({
        id: "custom-transparent",
        name: "custom",
        capability: "image",
        mode: "sync",
        endpoint: "/v1/images/generations",
        requestMap: {
          model: "$model",
          prompt: "$prompt",
          size: "$sizeOpenAI",
          response_format: { value: "b64_json" },
          background: "$background",
          output_format: "$outputFormat",
          negative_prompt: "$negativePrompt",
        },
        response: { path: "data", encoding: "base64", mime: "image/png" },
        supportsTransparentBackground: true,
      }),
    },
  });
  const stub = stubImageHttp([transparentSpritePng()]);
  const originalHasTransparency = tauri.hasTransparency;
  tauri.hasTransparency = async () => true;
  try {
    await runImageTask(cfg, figureTask(), cacheRoot, () => {}, { force: true, outputDir: ROOT });
    const body = stub.requests[0].body;
    assert(body.background === "transparent", "自定义模板声明支持后应带 background");
    assert(body.output_format === "png", "自定义模板声明支持后应带 output_format");
    const negative = String(body.negative_prompt ?? "");
    assert(!negative.includes("plain background"), `透明模式下负面词不得排除纯色背景：${negative}`);
    assert(!negative.includes("solid color background"), `透明模式下负面词不得排除纯色背景：${negative}`);
    assert(negative.includes("lowres"), "其余负面词必须保留");
    assert(negative.includes("half body"), "人物构图负面词必须保留");
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    resetTransparentBackgroundLines();
    setCutout("ai", false);
  }
}

/* ==================== ⑥ 收尾补齐：meta 口径一致 / 编辑端点不得误判线路 ==================== */

interface StoredMeta {
  transparent?: boolean;
  negativePrompt?: string | null;
}

async function readMeta(path: string): Promise<StoredMeta> {
  const { text } = await tauri.readTextFile(`${path}.meta.json`);
  return JSON.parse(text) as StoredMeta;
}

/**
 * 透明底成功那张图的 meta 必须与「已有成品」扫描的期望值**逐字段一致**。
 *
 * 期望值由 expectedImageMetaForTask 算出（单章裁剪 / generateImages 缓存扫描都用它）。
 * 若两处口径分叉（例如扫描仍按 transparent=false + 原负面词），这张刚付费生成的透明底图
 * 会被判成「生成参数不一致」→ 重新生成，恰好把该功能省下的那次调用又烧回去，
 * 而日志里只会显示一句「参数不一致」，根本看不出是判定口径分叉。
 */
async function testTransparentMetaMatchesScanExpectation(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-meta-transparent/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-meta-transparent`).catch(() => {});
  const cfg = imageCfg();
  const task = figureTask();
  const stub = stubImageHttp([transparentSpritePng()]);
  const originalHasTransparency = tauri.hasTransparency;
  const originalCutout = tauri.cutoutImage;
  tauri.hasTransparency = async () => true;
  tauri.cutoutImage = async (b64: string) => ({ dataB64: b64, method: "chroma" });
  try {
    const path = await runImageTask(cfg, task, cacheRoot, () => {}, { force: true, outputDir: ROOT });
    assert(path, "透明底立绘应产出文件");
    const meta = await readMeta(path);
    assert(meta.transparent === true, `透明底产物的 meta.transparent 必须是 true，实际 ${meta.transparent}`);
    const expected = expectedImageMetaForTask(task, cfg, DEFAULT_NEGATIVE);
    assert(meta.transparent === expected.transparent, "盘上 meta 的 transparent 必须等于缓存扫描的期望值");
    assert(meta.negativePrompt === expected.negativePrompt, `盘上 meta 的负面词必须等于扫描期望值：${meta.negativePrompt}`);
    assert(
      !(meta.negativePrompt ?? "").includes("plain background"),
      "透明底产物的 meta 必须记录**剔除冲突词后**的负面词（否则下次扫描必判不符）",
    );
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    tauri.cutoutImage = originalCutout;
    resetTransparentBackgroundLines();
    setCutout("ai", false);
  }
}

/**
 * 回退绿幕后 meta 必须**整体**切回绿幕口径（transparent=false + 未剔除冲突词的负面词）：
 * 盘上那张图是绿幕路径产出的，若仍按透明底口径写 meta，就是拿一份并不存在的图的参数去描述它，
 * 下一次缓存判定必然不符 → 每次跑管线都白重画一次。
 */
async function testFallbackMetaCaliber(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cacheRoot = `${ROOT}/case-meta-fallback/.novel2vn/cache`;
  await tauri.removePath(`${ROOT}/case-meta-fallback`).catch(() => {});
  const cfg = imageCfg();
  const task = figureTask();
  const stub = stubImageHttp([opaqueRgbPng(), opaqueRgbPng()]);
  const originalHasTransparency = tauri.hasTransparency;
  const originalCutout = tauri.cutoutImage;
  tauri.hasTransparency = async () => false;
  tauri.cutoutImage = async (b64: string) => ({ dataB64: b64, method: "chroma" });
  try {
    const path = await runImageTask(cfg, task, cacheRoot, () => {}, { force: true, outputDir: ROOT });
    assert(path, "回退后应产出文件");
    assert(stub.requests.length === 2, `应回退重画一次，实际 ${stub.requests.length}`);
    const meta = await readMeta(path);
    assert(meta.transparent === false, `回退绿幕后 meta.transparent 必须是 false（盘上是绿幕图），实际 ${meta.transparent}`);
    assert(
      (meta.negativePrompt ?? "").includes("plain background"),
      `回退绿幕后 meta 必须记录绿幕口径的负面词（未被剔除），实际 ${meta.negativePrompt}`,
    );
    // 与缓存扫描期望值一致（否决集合已含该线路 → 期望值也是绿幕口径）→ 下一次直接命中缓存
    const expected = expectedImageMetaForTask(task, cfg, DEFAULT_NEGATIVE);
    assert(meta.transparent === expected.transparent, "回退产物的 transparent 必须等于扫描期望值");
    assert(meta.negativePrompt === expected.negativePrompt, "回退产物的负面词必须等于扫描期望值");
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    tauri.cutoutImage = originalCutout;
    resetTransparentBackgroundLines();
    setCutout("ai", false);
  }
}

/**
 * 表情差分走 /images/edits（该端点**不带** background 参数）：回执图没有 alpha 只说明
 * 「我们没请求透明底」，不能据此判定**线路**不支持——不得记入否决集合、不得误告警。
 * #1612 修正契约：但回执不透明**本身**不能再照单全收——硬抠黑/白底会吃掉深色衣物
 * （实测：编辑回执压黑底的差分被硬抠后腰下服装大面积缺失）。新契约 = 该差分回退生图
 * （透明底生成 + 色度键），而线路判定仍不受影响。
 */
async function testEditRouteDoesNotFalselyRejectLine(): Promise<void> {
  resetTransparentBackgroundLines();
  setCutout("chroma", true);
  const cfg = imageCfg(); // gpt-image-2 → supportsImageEdits 为 true，表情差分走编辑端点
  const caseDir = `${ROOT}/case-edit-route`;
  const cacheRoot = `${caseDir}/.novel2vn/cache`;
  await tauri.removePath(caseDir).catch(() => {});
  const tasks = buildImageTasks([], cards, {
    styleAnchor: false, detail: "core", threeView: false, actions: false, figureEmotions: true,
  });
  const diff = tasks.find((t) => t.kind === "figure" && t.editVariant === "expression" && !!t.refFromTask);
  assert(diff, "应构建出表情差分任务（editVariant=expression，refFromTask 指向普通立绘）");
  assert(diff!.transparentPrompt, "表情差分任务同样带透明底版提示词（否则本用例覆盖不到）");
  const basePath = `${caseDir}/base.png`;
  await tauri.mkdirAll(caseDir);
  await tauri.writeFileBase64(basePath, transparentSpritePng());
  // 第一次：编辑回执不透明（中转把透明底压没了）；第二次：生图回退拿到真透明图
  const stub = stubImageHttp([opaqueRgbaPng(), transparentSpritePng()]);
  const logs: string[] = [];
  const originalHasTransparency = tauri.hasTransparency;
  const originalCutout = tauri.cutoutImage;
  tauri.hasTransparency = async () => true;
  tauri.cutoutImage = async (b64: string) => ({ dataB64: b64, method: "chroma" });
  try {
    const path = await runImageTask(cfg, diff!, cacheRoot, (e) => logs.push(e.message), {
      force: true,
      outputDir: ROOT,
      figureBase: { [diff!.refFromTask as string]: basePath },
    });
    assert(path, "编辑回执不透明时，绿幕重编辑产物应落盘");
    // 契约：编辑(1) + 绿幕基准重编辑(1) = 2 次请求，都走 edits 端点（编辑保身份，回执绿底由色度键处理）
    assert(stub.requests.length === 2, `编辑回执不透明应用绿幕基准重编辑一次，实际请求数 ${stub.requests.length}`);
    assert(stub.requests[0].url.includes("/images/edits"), `第一响应走编辑端点，实际 ${stub.requests[0].url}`);
    assert(!("background" in stub.requests[0].body), "编辑端点请求体不得带 background（该端点不支持该参数）");
    assert(stub.requests[1].url.includes("/images/edits"), `重编辑应仍走编辑端点（绿幕基准保身份），实际 ${stub.requests[1].url}`);
    assert(!transparentBackgroundRejected(cfg), "编辑端点产物无 alpha ≠ 线路不支持透明底，不得记入否决集合");
    assert(!logs.some((m) => m.includes("不支持透明底")), `不得误告警「线路不支持透明底」：${logs.join(" | ")}`);
    assert(logs.some((m) => m.includes("绿幕基准重编辑")), `应记录绿幕重编辑原因：${logs.join(" | ")}`);
  } finally {
    stub.restore();
    tauri.hasTransparency = originalHasTransparency;
    tauri.cutoutImage = originalCutout;
    resetTransparentBackgroundLines();
    setCutout("ai", false);
  }
}

/* ==================== 缓存 transparent 字段的方向性判定 ==================== */

/**
 * 实测事故回放：一次运行按 transparent=true 生成并已付费的图（44 张），在下一次运行
 * （开关关闭/线路被实测否决，期望 transparent=false）被整批判废重画。
 * 产物本身要么 API 直接回了 alpha、要么已过本地抠图——「比期望更透明」不应构成失效。
 */
function testTransparentMetaDirection(): void {
  const base = {
    v: 1 as const,
    adapter: null,
    model: "gpt-image-2",
    seed: 123,
    negativePrompt: null,
    promptVersion: 0,
    width: 1024,
    height: 1024,
  };
  // 期望非透明、缓存按透明底生成 → 仍命中（不作废已付费的透明产物）
  assert(
    imageMetaMatches({ ...base, transparent: true }, { ...base, transparent: false }),
    "缓存 transparent=true 不得因期望 false 被作废（已付费图整批判废重画的事故）",
  );
  // 期望透明、缓存按非透明底生成 → 必须失效重画（缓存可能是实底）
  assert(
    !imageMetaMatches({ ...base, transparent: false }, { ...base, transparent: true }),
    "期望透明底而缓存是非透明生成时必须失效",
  );
  // 同向一致
  assert(imageMetaMatches({ ...base, transparent: true }, { ...base, transparent: true }), "同向 true 应命中");
  assert(imageMetaMatches({ ...base, transparent: false }, { ...base, transparent: false }), "同向 false 应命中");
  // 存量 meta 无 transparent 字段（按 false 兜底）：期望 false 兼容存量
  const legacy = { ...base } as Partial<{ transparent: boolean }>;
  assert(imageMetaMatches({ ...base, ...legacy }, { ...base, transparent: false }), "存量 meta 缺 transparent 字段应按 false 兜底命中");
}

/* ==================== ⑥ 真透明成品的 meta 方向性复用 ==================== */

/**
 * 透明开关统一翻转后（旧记录 transparent=false、期望 true），已实测带真 alpha 的成品必须复用：
 * 不得为"统一口径"把一批已付费图整批判废。对照：不透明成品仍判失效重画。
 */
async function testTransparentArtifactReuse(): Promise<void> {
  const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const caseRoot = `${ROOT}/case-alpha-reuse`;
  rmSync(caseRoot, { recursive: true, force: true });
  mkdirSync(`${caseRoot}/images`, { recursive: true });
  const base = {
    v: 1 as const,
    adapter: null,
    model: "gpt-image-2",
    seed: 123,
    negativePrompt: null,
    promptVersion: 0,
    width: 1024,
    height: 1024,
  };
  const expected = { ...base, transparent: true };
  // ① 真透明成品（旧 meta 标 transparent=false）→ 复用
  const transPath = `${caseRoot}/images/figure_reuse_trans.png`;
  writeFileSync(transPath, Buffer.from(transparentSpritePng(), "base64"));
  writeFileSync(`${transPath}.meta.json`, JSON.stringify({ ...base, transparent: false }));
  assert(
    await cachedImageMetaMatches(transPath, expected),
    "旧记录按非透明生成、但成品实测带真 alpha → 不得判废重画",
  );
  // ② 不透明成品（同样 meta）→ 仍判失效
  const opaquePath = `${caseRoot}/images/figure_reuse_opaque.png`;
  writeFileSync(opaquePath, Buffer.from(opaqueRgbPng(), "base64"));
  writeFileSync(`${opaquePath}.meta.json`, JSON.stringify({ ...base, transparent: false }));
  assert(
    !(await cachedImageMetaMatches(opaquePath, expected)),
    "成品不透明且旧记录非透明 → 必须失效重画",
  );
  // ③ 其他参数不一致（如模型不同）→ 即使真透明也失效
  assert(
    !(await cachedImageMetaMatches(transPath, { ...expected, model: "other-model" })),
    "模型等其余参数不一致时不得借 alpha 通道放行",
  );
  rmSync(caseRoot, { recursive: true, force: true });
}

async function main(): Promise<void> {
  testCapabilityFlag();
  await testRequestBody();
  testPrompts();
  testNegativePrompt();
  testAlphaProbe();
  testTransparentMetaDirection();
  await testTransparentArtifactReuse();
  await testSkipsCutoutWhenModelReturnsAlpha();
  await testFallsBackToGreenScreenWhenLineIgnoresBackground();
  await testUntouchedWhenModelOrSwitchNotEnabled();
  await testLegacyEmptyAdapterChannel();
  await testCustomTemplateNegativePrompt();
  await testTransparentMetaMatchesScanExpectation();
  await testFallbackMetaCaliber();
  await testEditRouteDoesNotFalselyRejectLine();
  await tauri.removePath(ROOT).catch(() => {});
  console.log("=== 透明底专用路径测试通过（能力标记 / 请求参数 / 提示词 / 回执校验+回退 / 跳过抠图 / 非透明模型不受影响 / meta 口径一致 / 编辑端点不误判）===");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

export {};
