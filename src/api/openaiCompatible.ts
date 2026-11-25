import { httpStream, isTauri, tauri, type HttpResult } from "../utils/tauri";
import { activeAbortSignal } from "./abort";
import { version as APP_VERSION } from "../../package.json";
import type { ApiConfig, ChannelKey, ImageModelCapabilities, ImageReference } from "../core/types";
import { unifiedImage, unifiedTts, utf8FromB64, httpStatusError, isOfficialOpenAIImage } from "./universal";
import { normalizeBaseUrl, joinApiPath, customHeadersFor } from "./baseUrl";
import { resolveTemplate, resolveImageTemplate, getTemplate } from "./templates";
import { ConcurrencyLimiter } from "../utils/performance";
import { classifyError } from "../utils/errorClassifier";
import {
  configIsUsable,
  knownImageModelCapabilities,
  parseModelList,
  protocolForConfig,
  providerIdForConfig,
  referenceDataUrl,
  resolveImageModelCapabilities,
  routeImageReferences,
  MAX_MAX_OUTPUT_TOKENS,
  MIN_MAX_OUTPUT_TOKENS,
  type DiscoveredModel,
  type ProviderId,
} from "./providers";
export { ReferenceImageError } from "./providers";
import { zlibSync } from "fflate";
import { log, redactUrl } from "../utils/logger";

// #1569：本文件原先自带一份 httpStatusError，与 universal.ts 的那份**逐字相同**（都是挂 .status 的 Error）。
// 两份实现在今天都对，所以没有故障；但 classifyError 的双信号分类**完全依赖 .status 被挂上**——
// 将来只改一处、另一处漏改，那条 API 路径就会静默退化成「纯文本分类」，
// 而文本分类对 408/425 这类只靠状态码区分的错误无能为力（见 errorClassifier 的注释）。
// universal.ts 那份是导出的、且 universal 不依赖本文件（已核，无环），故复用它，只留一份实现。

/** #1411：用户显式放行局域网/本机其它端口（默认关闭）。types.ts 不加字段（另一路加），此处局部声明透传给 Rust http_request.allowLan。 */
function lanFlag(cfg: ApiConfig): boolean {
  return (cfg as { allowLan?: boolean }).allowLan === true;
}

/**
 * 全局图像请求并发上限：任务层并发再高（如 30），实际同时发往图片 API 的请求数也受此限制。
 * 许多图片服务（如 api2cn）并发上限很低，30 并发会触发大量 429；
 * 用信号量把实际并发压到 3，配合单请求退避即可稳定跑满而不再打爆服务端。
 * 上限会跟随每个 API 自己配置的「并发数」动态调整（setImageConcurrency），
 * 各 API（按 config.id 区分）持有独立限流器，互不影响。默认 3 仅是兜底，避免未设置时打爆服务端。
 */
const IMAGE_LIMITERS = new Map<string, ConcurrencyLimiter>();

function imageLimiterKey(cfg: ApiConfig): string {
  return cfg.id || `${cfg.baseUrl ?? ""}|${cfg.model ?? ""}`;
}

function imageLimiterFor(cfg: ApiConfig): ConcurrencyLimiter {
  const key = imageLimiterKey(cfg);
  let limiter = IMAGE_LIMITERS.get(key);
  if (!limiter) {
    limiter = new ConcurrencyLimiter(3);
    IMAGE_LIMITERS.set(key, limiter);
  }
  return limiter;
}

/**
 * 图像并发硬上限：即使用户在配置里填了 30/50，实际同时发往图片 API 的请求也不超过此值。
 * 第三方图像服务（如中转站）并发上限通常很低，30 并发极易触发 429（用户实测「生成图片都是 429」）。
 * 8 并发配合单请求退避足以稳定跑满大多数服务。
 */
const IMAGE_MAX_CONCURRENT = 8;

/** 设置某个 API 的图片请求并发上限（由生成/重生成入口按该 API 的并发配置调用），封顶到 IMAGE_MAX_CONCURRENT */
export function setImageConcurrency(cfg: ApiConfig, n: number): void {
  imageLimiterFor(cfg).setMaxConcurrent(Math.max(1, Math.min(IMAGE_MAX_CONCURRENT, Math.floor(n) || 1)));
}

/** 在图像 API 的并发限流下执行（供编辑端点等旁路请求复用，与 generateImage 同口径） */
export function runWithImageLimit<T>(cfg: ApiConfig, task: () => Promise<T>): Promise<T> {
  return imageLimiterFor(cfg).run(task);
}

/**
 * 文本/视觉 LLM 请求并发上限（按 API 隔离，各配置互不影响）。
 * 文本请求体可达 2 万+ 字符，并发过大会同时向文本 API 发大请求，触发网关限流 / error sending request。
 * 因此每个文本/视觉 API 各自持有独立限流器，上限跟随该 API 配置的「并发数」（setLlmConcurrency），
 * 默认 3 是兜底，封顶 8（防止把「并发数」填成 50 后真的并发 50 个大请求打爆网关）。图片有独立 IMAGE_LIMITERS（可调）。
 */
const LLM_LIMITERS = new Map<string, ConcurrencyLimiter>();

/**
 * 文本/视觉并发硬上限（B108）：配置里填再大也不会超过此值。
 * 与图片侧的 IMAGE_MAX_CONCURRENT 同一思路：并发到底层 API 之前先被信号量压住。
 */
const LLM_MAX_CONCURRENT = 8;

function llmLimiterKey(cfg: ApiConfig): string {
  return cfg.id || `${cfg.baseUrl ?? ""}|${cfg.model ?? ""}`;
}

function llmLimiterFor(cfg: ApiConfig): ConcurrencyLimiter {
  const key = llmLimiterKey(cfg);
  let limiter = LLM_LIMITERS.get(key);
  if (!limiter) {
    limiter = new ConcurrencyLimiter(3);
    LLM_LIMITERS.set(key, limiter);
  }
  return limiter;
}

/** 设置某个 API 的文本/视觉请求并发上限（由文本生成/视觉守门入口按该 API 的并发配置调用），封顶到 LLM_MAX_CONCURRENT */
export function setLlmConcurrency(cfg: ApiConfig, n: number): void {
  llmLimiterFor(cfg).setMaxConcurrent(Math.max(1, Math.min(LLM_MAX_CONCURRENT, Math.floor(n) || 1)));
}

/** 计算某个配置在限流器表里的 key（与内部 imageLimiterKey / llmLimiterKey 口径一致） */
export function limiterKeyForConfig(cfg: ApiConfig): string {
  return cfg.id || `${cfg.baseUrl ?? ""}|${cfg.model ?? ""}`;
}

/**
 * B34：限流器是按配置 key 常驻的 Map（IMAGE_LIMITERS / LLM_LIMITERS），删除/更换 API 配置后
 * 旧条目不会自动释放，长期改配置会让 Map 无界增长。提供两个清理入口：
 * - pruneLimiters(activeKeys)：只保留仍存在配置的 key（推荐接线）；
 * - disposeLimiters()：清空全部（等价于重置所有限流状态）。
 * 接线点：stores/config.ts 删除 API 配置处（该文件不在本次改动白名单，需另行接线）：
 *   pruneLimiters(configState.channels.map(limiterKeyForConfig))
 */
export function pruneLimiters(activeKeys: Iterable<string>): void {
  const keep = new Set(activeKeys);
  for (const key of [...IMAGE_LIMITERS.keys()]) if (!keep.has(key)) IMAGE_LIMITERS.delete(key);
  for (const key of [...LLM_LIMITERS.keys()]) if (!keep.has(key)) LLM_LIMITERS.delete(key);
}

/**
 * 通过 OpenAI 兼容的 GET /models 拉取模型列表，并按通道能力过滤。
 * 无 apiKey 或请求失败时抛出可读错误；返回的列表可存入 config.extra.discoveredModels。
 */
export async function fetchModelsForChannel(cfg: ApiConfig, kind: ChannelKey): Promise<DiscoveredModel[]> {
  if (!cfg.baseUrl?.trim()) throw new Error("请先填写 Base URL 再刷新模型");
  const base = normalizeBaseUrl(cfg.baseUrl, cfg.extra?.pathPrefix as string | undefined);
  // joinApiPath：base 带 query 时把 /models 拼进 pathname 而不是 query（B109）
  const url = joinApiPath(base, "/models");
  // 1295：URL 可能含 ?key=（Gemini 风格），落盘前经 redactUrl（logger 侧亦会二次脱敏）。
  log.info("api", "拉取模型列表", { url: redactUrl(url), kind, model: cfg.model, apiKey: maskKey(cfg.apiKey) });
  const response = await tauri.http({
    method: "GET",
    url,
    headers: {
      Accept: "application/json",
      ...headersFor(cfg),
    },
    timeoutSecs: 20,
    // #1411：显式放行才透传 allowLan（默认关闭，Rust 侧仍拒绝局域网/回环其它端口）
    allowLan: lanFlag(cfg),
  } as unknown as Parameters<typeof tauri.http>[0], activeAbortSignal());
  if (response.status >= 400) {
    const raw = utf8FromB64(response.bodyBase64).slice(0, 400);
    log.error("api", "拉取模型列表失败", { url: redactUrl(url), status: response.status, raw });
    throw new Error(`模型列表接口返回 ${response.status}${raw ? `：${raw}` : ""}`);
  }
  // JSON 解析失败必须给出可读错误（B107）：中转站/网关会返回 HTML 错误页，
  // 之前的裸 JSON.parse 会把 "Unexpected token '<'..." 抛给用户，看不出是哪一步失败。
  let payload: unknown;
  try {
    payload = JSON.parse(utf8FromB64(response.bodyBase64));
  } catch {
    const head = utf8FromB64(response.bodyBase64).slice(0, 120);
    log.error("api", "模型列表响应不是合法 JSON", { url: redactUrl(url), head });
    throw new Error(`模型列表响应不是合法 JSON：${head}`);
  }
  const provider = providerIdForConfig(cfg);
  const models = parseModelList(payload, provider).filter(
    (model) => model.capabilities.length === 0 || model.capabilities.includes(kind),
  );
  // 部分供应商的 /models 接口只返回对话模型，图像/语音模型不会出现在列表里。
  // 对这些供应商补充内置建议模型，保证下拉框能选到（如 MiniMax 的 image-01 / speech-2.8-hd）。
  const providerBuiltins = BUILTIN_CHANNEL_MODELS[provider]?.[kind] ?? [];
  for (const builtin of providerBuiltins) {
    if (!models.some((model) => model.id === builtin)) {
      models.push({ id: builtin, capabilities: [kind] });
    }
  }
  log.info("api", "拉取模型列表成功", { url, kind, count: models.length, builtins: providerBuiltins });
  return models;
}

/** 掩码 API Key，避免日志泄露密钥 */
function maskKey(key?: string): string {
  if (!key) return "(未设置)";
  if (key.length <= 8) return "***";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function b64ToUtf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try {
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return bin;
  }
}

/** 供应商 /models 接口遗漏的通道内置模型（如 MiniMax 图像/语音），保证模型下拉可选 */
const BUILTIN_CHANNEL_MODELS: Partial<Record<ProviderId, Partial<Record<ChannelKey, string[]>>>> = {
  minimax: {
    image: ["image-01", "image-01-live"],
    tts: ["speech-2.8-hd", "speech-2.8-turbo", "speech-2.6-hd", "speech-2.6-turbo", "speech-02-hd", "speech-02-turbo"],
  },
  siliconflow: {
    image: ["Qwen/Qwen-Image-Edit-2509", "black-forest-labs/FLUX.1-schnell", "Kwai-Kolors/Kolors"],
    tts: ["FunAudioLLM/CosyVoice2-0.5B", "fishaudio/fish-speech-1.5"],
  },
  openai: {
    image: ["gpt-image-1", "dall-e-3"],
    tts: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
  },
};

/* normalizeBaseUrl 已移至 ./baseUrl（与通用适配器共用，避免循环依赖） */

/**
 * opencode.ai「OpenCode Go」网关要求客户端为每个会话携带稳定的 x-opencode-session
 * 与自定义 User-Agent（否则返回 400 MissingSessionID，见 https://opencode.ai/docs/go/）。
 * 会话 ID 每次应用启动生成一次并全程复用，满足“稳定会话 ID”的要求。
 */
const OPENCODE_HOST = /(?:^|\.)opencode\.ai$/i;
const DEFAULT_USER_AGENT = `NovelForge/${APP_VERSION}`;
let opencodeSessionId = "";

function sessionIdFor(baseUrl: string | undefined): string | undefined {
  let host = "";
  try {
    host = new URL(baseUrl ?? "").hostname;
  } catch {
    /* 非法 URL 跳过 */
  }
  if (!OPENCODE_HOST.test(host)) return undefined;
  if (!opencodeSessionId) {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        opencodeSessionId = crypto.randomUUID();
      }
    } catch {
      /* 回退随机串 */
    }
    if (!opencodeSessionId) {
      opencodeSessionId = `nf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
    }
  }
  return opencodeSessionId;
}

/* customHeadersFor 已移至 ./baseUrl（文本/视觉/图像/配音所有通道共用） */

export function headersFor(cfg: ApiConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    ...customHeadersFor(cfg),
  };
  const session = sessionIdFor(cfg.baseUrl);
  if (session) {
    headers["x-opencode-session"] = session;
    if (!headers["User-Agent"]) headers["User-Agent"] = DEFAULT_USER_AGENT;
  }
  return headers;
}
interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
  timeoutSecs?: number;
  onUsage?: (promptTokens: number, completionTokens: number) => void;
  /** JSON 输出被截断时最多续写次数（默认 3） */
  maxContinue?: number;
  /** 续写进度下限（字符）：从第 2 次续写起，本轮新增内容低于此值视为模型停滞
   *  （挤牙膏式输出），停止续写走解析/修复，避免无限续写小片段烧钱；默认 0=不检查 */
  minContinueProgress?: number;
  /** JSON 解析失败时最多修复重试次数（默认 2） */
  maxRepair?: number;
  /** OpenAI 兼容 function calling：提供后请求体带上 tools/tool_choice，响应可返回 toolCalls */
  tools?: ChatTool[];
  /** 工具选择策略：默认 "auto"；可指定 "none"、"required" 或具体函数名（如 { type: "function", function: { name } }） */
  toolChoice?: string | Record<string, unknown>;
  /**
   * 模型调用预算（B91）：chatJson 用它把「截断续写 × 预算升级 × JSON 修复」的总请求数封顶，
   * 避免一次调用打出几十个付费请求。由 chatJson 内部创建，调用方通常不需要传。
   */
  requestBudget?: { used: number; max: number };
  /**
   * B93：可选中止信号。传入后：
   * - 每次发起请求/重试前检查 aborted，已中止立即抛「已中止」；
   * - withRetry 的退避 sleep（最长 60s）改成分段可中断等待，用户点停止后不再空等。
   * 默认不传，行为与旧版完全一致；接线点：管线/素材重生成的 aborted 回调可桥接为
   * AbortController.signal 后透传给 chatCompletion / chatJson / chatVision。
   */
  signal?: AbortSignal;
  /**
   * 超时重试配额（默认与 withRetry 的 retries 一致）：单次请求总超时后最多再等量重试几次。
   * 剧本等大输出场景传 0——第一次超时即抛，由上层按段落拆小后重试（小请求才 fit 得进超时），
   * 而不是把同一个巨型请求烧 N×300s 注定失败。
   */
  timeoutRetries?: number;
  /**
   * 模型请求进度事件（可选）：chatJson/chatCompletion 在「请求重试、预算升级、收到响应、
   * 截断续写、JSON 修复」时触发。调用方可据此打面向用户的进度日志，避免长调用期间无输出。
   * 不传则行为与旧版完全一致。
   */
  onEvent?: (e: LlmProgressEvent) => void;
  /**
   * 流式增量进度（可选，仅剧本路径接线）：传入后请求体带 stream/stream_options，经 Tauri
   * nf-http-stream 事件边收边回调「已生成正文/思考字符数」（≥100ms 节流，每次新请求开始先回调 0/0）。
   * 网页版/非 Tauri 拿不到流式接口时静默回退整包请求；不传则行为与旧版完全一致。
   */
  onDelta?: (d: { contentChars: number; reasoningChars: number }) => void;
}

/** 模型请求进度事件：供长调用（剧本/提取等）向用户透出"正在发生什么" */
export interface LlmProgressEvent {
  kind: "retry" | "escalate" | "response" | "continue" | "repair";
  /** 第几次（retry=withRetry 轮次；escalate=升级级数；response=累计请求数；continue/repair=轮次） */
  attempt: number;
  finishReason?: string;
  contentLen?: number;
  accumulatedLen?: number;
  delayMs?: number;
  message?: string;
}

/** OpenAI 兼容 tool 定义（function calling） */
export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

/** 模型发起的工具调用 */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

type ChatMessageRole = "system" | "user" | "assistant" | "tool";

/** 支持 function calling 的对话消息；无工具调用时与旧 { role, content } 完全兼容 */
export interface ChatMessage {
  role: ChatMessageRole;
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

interface VisionChatOptions extends ChatOptions {
  imageMime?: string;
}

type VisionApiErrorCode =
  | "VISION_CONFIGURATION_INVALID"
  | "VISION_CAPABILITY_UNSUPPORTED"
  | "VISION_RESPONSE_INVALID"
  | "VISION_UNAVAILABLE";

export class VisionApiError extends Error {
  constructor(message: string, public readonly code: VisionApiErrorCode) {
    super(message);
    this.name = "VisionApiError";
  }
}

const VISION_REFUSAL = /(?:cannot|can't|unable to)\s+(?:view|see|inspect|process|access|analy[sz]e).{0,30}(?:image|picture)|text[- ]only|不支持.{0,12}(?:图片|图像|视觉)|无法.{0,12}(?:查看|识别|分析|处理).{0,12}(?:图片|图像)/i;

function imageMimeFromBase64(dataB64: string): string {
  if (dataB64.startsWith("/9j/")) return "image/jpeg";
  if (dataB64.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

function imageDataUrl(image: string, mime?: string): string {
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(image)) return image;
  const resolvedMime = mime?.startsWith("image/") ? mime : imageMimeFromBase64(image);
  return `data:${resolvedMime};base64,${image}`;
}

function visionHttpError(status: number, raw: string): Error {
  if (VISION_REFUSAL.test(raw) || /(?:image_url|multimodal|vision).{0,40}(?:not supported|unsupported|not accept)/i.test(raw)) {
    return new VisionApiError(`当前模型不支持图像识别：${raw.slice(0, 200)}`, "VISION_CAPABILITY_UNSUPPORTED");
  }
  if ([400, 401, 403, 404].includes(status)) {
    return new VisionApiError(`图像识别 API 配置错误 ${status}: ${raw.slice(0, 200)}`, "VISION_CONFIGURATION_INVALID");
  }
  return new Error(`图像识别 API 返回错误 ${status}: ${raw.slice(0, 300)}`);
}

/** MiniMax 等厂商会把错误放进 HTTP 200 响应体的 base_resp 字段，这里提取成可读信息 */
function extractProviderBaseError(data: unknown): string | null {
  const baseResp = (data as { base_resp?: { status_code?: unknown; status_msg?: string } })?.base_resp;
  if (baseResp && typeof baseResp.status_code === "number" && baseResp.status_code !== 0) {
    const message = typeof baseResp.status_msg === "string" && baseResp.status_msg.trim()
      ? baseResp.status_msg
      : "无详细说明";
    return `MiniMax 错误 ${baseResp.status_code}: ${message}`;
  }
  return null;
}

/**
 * chatJson 模型调用预算耗尽（B91）。
 * 归为硬失败：预算已满时再重试也只会立刻再次超限，不能让 withRetry 把它当 unknown 再退避重试 4 次。
 */
class ChatRequestBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatRequestBudgetError";
  }
}

/**
 * 思考型模型「只思考、正文为空」的可判定错误。
 * 不挂 HTTP status：避免被 classifyError 当 invalid_param 硬失败，从而无法在上层
 * （script.ts genOnePart）做「原样重发 → 拆小」的受控重试。
 * withRetry 与 chatJson 都不得自动重试它（重试一次就再经历一轮同样长的思考）；
 * 由上层按其独立计数决定重试次数。
 */
export class EmptyContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptyContentError";
  }
}

/**
 * B93：可中止等待。重试退避最长 60s，用户点停止后不该继续空等；
 * 有 signal 时监听 abort 立即以「已中止」拒绝，无 signal 时保持旧行为。
 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(new Error("已中止"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("已中止"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 统一重试：错误分类驱动 + 递增间隔（首次 1s、二次 10s、之后 +10s，封顶 60s）。
 * 硬失败（鉴权/参数/中止/内容审查）立即抛出；网络/限流/未知退避重试。
 * 对不稳定中转代理（如 opencode.ai/zen）提供更充分的恢复机会：最多 4 次重试。
 * B93：可选 signal——进入重试与退避等待都会检查中止。
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts?: { retries?: number; delayFor?: (attempt: number) => number; signal?: AbortSignal; onRetry?: (attempt: number, delayMs: number, err: unknown) => void; timeoutRetries?: number },
): Promise<T> {
  const retries = opts?.retries ?? 4;
  const delayFor = opts?.delayFor ?? retryDelayFor;
  // 超时单独配额（默认与 retries 一致）：300s 总超时后等量重试注定再次超时，
  // 配额耗尽直接抛出由上层降级（拆分/换通道），不再烧 N×300s 硬扛
  const timeoutCap = opts?.timeoutRetries ?? retries;
  let timeoutCount = 0;
  for (let attempt = 0; ; attempt++) {
    if (opts?.signal?.aborted) throw new Error("已中止");
    try {
      return await fn();
    } catch (e) {
      // 视觉能力不支持/响应结构非法：模型就是不看图或返回空，重试 4 次只会白烧付费请求（B92）
      if (e instanceof VisionApiError && (e.code === "VISION_CAPABILITY_UNSUPPORTED" || e.code === "VISION_RESPONSE_INVALID")) {
        throw e;
      }
      // chatJson 请求预算耗尽：重试也不会恢复，直接抛出（B91）
      if (e instanceof ChatRequestBudgetError) throw e;
      // 「只思考未产出正文」：自动重试会再经历一轮同样长的思考，仍是硬失败；
      // 由上层（剧本 genOnePart）按独立计数受控重试/拆分。
      if (e instanceof EmptyContentError) throw e;
      const status = typeof (e as { status?: number }).status === "number" ? (e as { status?: number }).status : undefined;
      const cls = classifyError(e, status);
      if (cls === "auth" || cls === "invalid_param" || cls === "aborted" || cls === "content_moderation") {
        throw e;
      }
      if (attempt >= retries) throw e;
      // 超时类失败单独计数：配额内走正常退避，配额耗尽直接抛出（上层据此拆分降级）
      const timeoutMsg = String(e instanceof Error ? e.message : e);
      if (/timed out|timeout|error sending request/i.test(timeoutMsg)) {
        timeoutCount++;
        if (timeoutCount > timeoutCap) throw e;
      }
      // 后端过载/限流（429/502/503/504）：1s/10s 的退避等于轰炸已过载的后端，延长 6 倍
      // （约 6s/60s/120s/180s）给服务端恢复时间；普通网络错误保持原退避
      const overloaded = status === 429 || status === 502 || status === 503 || status === 504;
      const delay = overloaded ? delayFor(attempt) * 6 : delayFor(attempt);
      log.warn("api", `请求失败，${delay / 1000}s 后第 ${attempt + 1} 次重试${overloaded ? "（后端过载/限流，已延长等待）" : ""}`, {
        status: status ?? 0,
        message: String(e instanceof Error ? e.message : e).slice(0, 300),
      });
      opts?.onRetry?.(attempt + 1, delay, e);
      await sleepAbortable(delay, opts?.signal);
    }
  }
}

export function retryDelayFor(attempt: number): number {
  return attempt === 0 ? 1000 : Math.min(60_000, Math.max(1, attempt) * 10_000);
}

/** 生成吞吐下限（tok/s）：超时按它给足余量，避免把「慢但在出字」的请求掐死 */
const MIN_GEN_TOKENS_PER_SEC = 30;

/**
 * 单次请求超时（秒，纯函数，供单测）：调用方给的 timeoutSecs 是「期望预算」下的超时，
 * 实际预算更大时按比例放宽；再叠加吞吐下限（30 tok/s）——32K 输出在 100 tok/s 的模型上要约 330s，
 * 死守 300s 会把本来能成功的请求掐掉（第 2 章 300s 事件），掐掉后又要拆小重跑，反而更慢更贵。
 * 上限 30 分钟（真·卡死仍有界，心跳每 90s 可见、可随时停止）。
 */
export function requestTimeoutSecs(baseTimeout: number, budget: number, contentBudget: number): number {
  const scaled = (baseTimeout * budget) / Math.max(1, contentBudget);
  const byThroughput = budget / MIN_GEN_TOKENS_PER_SEC;
  return Math.min(1_800, Math.max(baseTimeout, Math.round(Math.max(scaled, byThroughput))));
}

/* ============ 「匿名/未知模型」最大输出上限自动学习 ============ */

/**
 * 已学到的模型最大输出上限（内存缓存，键 = baseUrl|model）。
 * 未知模型无法预知上限：先按默认预算发请求，被厂商 400 拒绝时从报错里解析出真实上限，
 * 自动降级重试一次并记在这里；之后同一模型的请求在进入 chatCompletion 时先 clamp，
 * 不再撞 400，也无需用户手改配置。仅影响 max_tokens，不改变 requestBudget/续写/升级计数。
 */
const learnedMaxTokensLimits = new Map<string, number>();

/** 缓存键：baseUrl + model（与限流器口径一致的字符串拼接，避免多通道相互污染） */
function maxTokensLimitKey(cfg: ApiConfig): string {
  return `${cfg.baseUrl ?? ""}|${cfg.model ?? ""}`;
}

/** 只匹配明确描述输出 token 上限的措辞，避免把请求值或上下文长度误学成输出上限。 */
const MAX_TOKENS_LIMIT_PATTERNS = [
  /(?:less\s+than(?:\s+or\s+equal\s+to)?|no\s+more\s+than|at\s+most)[^\d]{0,40}(\d{2,7})/i,
  /(?:<=|≤)[^\d]{0,12}(\d{2,7})/i,
  /(?:maximum|max)\s+(?:allowed|output|completion|limit)(?:\s+tokens?)?[^\d]{0,40}(\d{2,7})/i,
  /(?:allowed|limit)\s+(?:max_(?:completion_)?tokens|output(?:_tokens)?|completion(?:_tokens)?)[^\d]{0,40}(\d{2,7})/i,
  /exceed\w*[^\d]{0,40}(?:maximum|allowed|limit)[^\d]{0,24}(\d{2,7})/i,
  /(?:最大|上限|不能超过|不超过|至多|小于等于)[^\d]{0,40}(\d{2,7})/i,
];

/**
 * 从厂商 400 报错文本里解析「最大输出 token 上限」（纯函数，供单测）。
 * 只在报文同时提到 max_tokens / max_completion_tokens 且出现数字时生效：
 * - 只接受明确描述输出上限的措辞（maximum allowed / less than / exceeds the limit / 最大 / ≤ …），
 *   避免把「我们发出去的那个数」当成上限（如 `max_tokens: 131072 is greater than the maximum allowed 65536`）；
 * - 不从模糊报文中猜数字，避免把请求值或上下文限制缓存成输出上限；
 * - 结果 clamp 到 [MIN_MAX_OUTPUT_TOKENS, MAX_MAX_OUTPUT_TOKENS]，无法明确解析时返回 undefined。
 */
export function parseMaxTokensLimitFromError(bodyText: string): number | undefined {
  const text = String(bodyText ?? "").slice(0, 4_000);
  if (!/max_(?:completion_)?tokens/i.test(text)) return undefined;
  const clamp = (n: number): number =>
    Math.min(MAX_MAX_OUTPUT_TOKENS, Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(n)));
  for (const pattern of MAX_TOKENS_LIMIT_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isFinite(n) && n >= 1) return clamp(n);
  }
  return undefined;
}

/* ============ SSE 流式解析（剧本路径「已生成 N 字」进度） ============ */

/** SSE 增量解析状态（parseSseChunks 返回新状态，便于单测与快照） */
export interface SseStreamState {
  /** 未以行尾结束的残留文本（跨 chunk 半行，保留到下次拼接） */
  pending: string;
  /** 累积正文（choices[0].delta.content） */
  content: string;
  /** 累积思考（choices[0].delta.reasoning_content，兼容 reasoning 字段） */
  reasoning: string;
  finishReason?: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** 是否见过 data: 行（false = 响应体不是 SSE，调用方应回退按 JSON 解析） */
  sawData: boolean;
  /** 是否收到 data: [DONE] */
  done: boolean;
}

/** 残留文本上限：非 SSE 响应（整包 JSON 无换行）时防止 pending 无界增长 */
const SSE_MAX_PENDING = 1024 * 1024;

export function initialSseState(): SseStreamState {
  return {
    pending: "",
    content: "",
    reasoning: "",
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    sawData: false,
    done: false,
  };
}

/** 解析单个 SSE data 载荷：优先整体 JSON；失败时按括号平衡拆「一行内拼接的多个 JSON 事件」 */
function parseSsePayloads(payload: string): unknown[] {
  try {
    return [JSON.parse(payload)];
  } catch {
    /* 继续尝试拼接拆分 */
  }
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(payload.slice(start, i + 1)));
        } catch {
          /* 残缺对象忽略 */
        }
        start = -1;
      }
    }
  }
  return out;
}

/**
 * 增量解析 SSE（纯函数，供单测）：处理 data: {json} / data: [DONE] / 空行 / \n、\r\n、\r 行尾 /
 * 注释行（: ping 等 keep-alive）/ 一行内多个事件 / 跨 chunk 半行（保留到下次）。
 * 从 choices[0].delta.content / .reasoning_content 累积文本与字符数，取 finish_reason 与 usage token
 *（含 completion_tokens_details.reasoning_tokens）。返回新状态，不改入参。
 */
export function parseSseChunks(state: SseStreamState, chunk: string): SseStreamState {
  let pending = state.pending + chunk;
  let content = state.content;
  let reasoning = state.reasoning;
  let finishReason = state.finishReason;
  let promptTokens = state.promptTokens;
  let completionTokens = state.completionTokens;
  let reasoningTokens = state.reasoningTokens;
  let sawData = state.sawData;
  let done = state.done;

  for (;;) {
    // 行尾支持 \n / \r\n / \r：\r 落在 chunk 末尾时按行尾处理，下一段若以 \n 开头只会多出一个空行（被忽略）
    let lineEnd = -1;
    for (let i = 0; i < pending.length; i++) {
      const ch = pending[i];
      if (ch === "\n" || ch === "\r") {
        lineEnd = i;
        break;
      }
    }
    if (lineEnd < 0) break;
    const rawLine = pending.slice(0, lineEnd);
    const terminatorLen = pending[lineEnd] === "\r" && pending[lineEnd + 1] === "\n" ? 2 : 1;
    pending = pending.slice(lineEnd + terminatorLen);
    if (!rawLine || rawLine.startsWith(":")) continue; // 空行分隔 / keep-alive 注释
    if (!rawLine.startsWith("data:")) continue; // event:/id:/retry: 等字段与内容无关
    sawData = true;
    const payload = rawLine.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      done = true;
      continue;
    }
    for (const event of parseSsePayloads(payload)) {
      const ev = event as { choices?: unknown; usage?: unknown };
      const choice = Array.isArray(ev?.choices)
        ? (ev.choices[0] as { delta?: unknown; message?: unknown; finish_reason?: unknown })
        : undefined;
      if (choice && typeof choice === "object") {
        // delta 为主；message 兜底兼容把非流式响应体塞进 data: 的网关
        const delta = (choice.delta ?? choice.message) as
          | { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }
          | undefined;
        if (delta && typeof delta === "object") {
          if (typeof delta.content === "string" && delta.content) content += delta.content;
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) reasoning += delta.reasoning_content;
          else if (typeof delta.reasoning === "string" && delta.reasoning) reasoning += delta.reasoning;
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
      }
      const usage = ev?.usage as
        | { prompt_tokens?: unknown; completion_tokens?: unknown; completion_tokens_details?: { reasoning_tokens?: unknown } }
        | undefined;
      if (usage && typeof usage === "object") {
        if (typeof usage.prompt_tokens === "number") promptTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number") completionTokens = usage.completion_tokens;
        const rt = usage.completion_tokens_details?.reasoning_tokens;
        if (typeof rt === "number") reasoningTokens = rt;
      }
    }
  }
  // 非 SSE 响应（无 data: 行）时 pending 会一直累积整包 JSON：超上限只留尾部（纯防御，不影响解析）
  if (pending.length > SSE_MAX_PENDING) pending = pending.slice(-SSE_MAX_PENDING);
  return { pending, content, reasoning, finishReason, promptTokens, completionTokens, reasoningTokens, sawData, done };
}

export async function chatCompletion(
  cfg: ApiConfig,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<{ content: string; promptTokens: number; completionTokens: number; finishReason?: string; toolCalls?: ToolCall[] }> {
  const base = normalizeBaseUrl(cfg.baseUrl, (cfg.extra?.pathPrefix as string) || undefined);
  // joinApiPath：base 带 query 时接口路径不能落进 query（B109）
  const url = joinApiPath(base, "/chat/completions");
  const done = log.time("api", `chatCompletion ${cfg.model}`);
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    temperature: opts.temperature ?? 0.7,
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (opts.json) {
    body.response_format = { type: "json_object" };
    body.temperature = 0.2;
  }
  if (opts.tools?.length) {
    body.tools = opts.tools;
    body.tool_choice = opts.toolChoice ?? "auto";
  }
  // 关闭深度思考（可选，通道级 extra.disableThinking）：
  // `thinking` 不是 OpenAI 标准字段，只有支持它的厂商（如小米 MiMo）才认。
  // 因此默认不发送，避免其他厂商/网关因未知字段报错；仅在开关为 true 时按厂商文档
  // 放在请求体顶层（OpenAI 兼容 SDK 里对应 extra_body，落到原始 HTTP 就是顶层字段）。
  if (cfg.extra?.disableThinking === true) {
    body.thinking = { type: "disabled" };
  }
  log.info("api", "LLM 请求发出", {
    url: redactUrl(url),
    model: cfg.model,
    modelJson: JSON.stringify(cfg.model),
    baseUrl: cfg.baseUrl,
    pathPrefix: cfg.extra?.pathPrefix,
    apiKey: maskKey(cfg.apiKey),
    messageCount: messages.length,
    messages: messages.map((m) => ({ role: m.role, len: m.content?.length ?? 0, head: (m.content ?? "").slice(0, 200) })),
    json: !!opts.json,
    maxTokens: opts.maxTokens,
    temperature: body.temperature,
    bodyJson: JSON.stringify(body).slice(0, 400),
  });

  // 预算策略（不针对任何特定模型/厂商）：
  // 调用方给的 maxTokens 是"期望正文"的预算。思考型模型会把思维链也算进 max_tokens，
  // 一旦思考量超过该预算，就会 content 为空 + finish_reason=length。此时按模型实际报告的思考量
  // （reasoning_tokens，缺失则按 reasoning 文本估算）把预算补成「思考量 + 正文预算」重发，
  // 而不是固定小步放大（固定步长在重思考模型上永远追不上思考量）。
  const contentBudget = opts.maxTokens ?? 8000;
  const MAX_OUTPUT_TOKENS = 128_000;
  const MAX_ESCALATIONS = 3;
  // 单次请求超时按预算缩放（上限 30 分钟）
  const baseTimeout = opts.timeoutSecs ?? 180;
  const timeoutFor = (budget: number): number => requestTimeoutSecs(baseTimeout, budget, contentBudget);

  const perform = async (tokenBudget: number) => {
    // B93：中止检查放在预算计数之前——已中止不消耗调用预算，也不再发出付费请求
    if (opts.signal?.aborted) throw new Error("已中止");
    // 全局请求预算（B91）：跨 chatCompletion 多次调用累加，防止 chatJson 的
    //「预算升级 × 截断续写 × JSON 修复」相乘后打出几十个付费请求。
    const budget = opts.requestBudget;
    if (budget) {
      if (budget.used >= budget.max) {
        throw new ChatRequestBudgetError(
          `chatJson 模型调用次数已达上限（${budget.max} 次，含截断续写/JSON 修复/预算升级）。已停止以免重复付费；可调低 maxTokens、减少 maxContinue/maxRepair 后重试`,
        );
      }
      budget.used += 1;
    }
    const requestBody = { ...body };
    if (tokenBudget > 0) requestBody.max_tokens = tokenBudget;
    // 流式（仅剧本路径接线 opts.onDelta）：请求体带 stream/stream_options，Rust 侧边收边 emit 增量，
    // 这里把「已生成 N 字」透出给心跳；网页版/流式失败时回退整包重发一次，不让用户任务失败。
    const wantStream = !!opts.onDelta && isTauri();
    const bodyFor = (streaming: boolean): string => {
      const payload = { ...requestBody };
      if (streaming) {
        payload.stream = true;
        payload.stream_options = { include_usage: true };
      }
      return JSON.stringify(payload);
    };
    const transportArgs = (streaming: boolean): Parameters<typeof tauri.http>[0] =>
      ({
        method: "POST",
        url,
        headers: headersFor(cfg),
        body: bodyFor(streaming),
        timeoutSecs: timeoutFor(tokenBudget),
        // #1411：显式放行才透传 allowLan（默认关闭）
        allowLan: lanFlag(cfg),
      }) as unknown as Parameters<typeof tauri.http>[0];
    // 新请求开始：进度计数清零（心跳不显示上一请求的残留数字）
    opts.onDelta?.({ contentChars: 0, reasoningChars: 0 });
    let res: HttpResult | undefined;
    let sse: SseStreamState | undefined;
    if (wantStream) {
      let live = initialSseState();
      let lastNotify = 0;
      const notify = (): void => {
        const now = Date.now();
        if (now - lastNotify < 100) return;
        lastNotify = now;
        opts.onDelta?.({ contentChars: live.content.length, reasoningChars: live.reasoning.length });
      };
      const streamSignal = opts.signal ?? activeAbortSignal();
      let streamed: HttpResult | null = null;
      try {
        streamed = await httpStream(
          transportArgs(true),
          (chunkText) => {
            live = parseSseChunks(live, chunkText);
            notify();
          },
          streamSignal,
        );
      } catch (e) {
        // 用户中止必须原样抛出（重发等于对已取消的请求继续计费）
        const errText = String(e instanceof Error ? e.message : e);
        // #1557：改用唯一的中止判定来源。原实现自带一份窄正则（缺 aborted / canceled 单 l、已取消），
        // 而 web 运行时 fetch 中止抛的正是「The user aborted a request.」——漏判后不会原样抛出，
        // 会掉进下面的「回退整包请求重发一次」：**对用户已经取消的请求继续计费**（正是上一行注释禁止的事）。
        if (streamSignal?.aborted || classifyError(e) === "aborted") throw e;
        log.warn("api", "流式请求失败，回退整包请求重发一次", {
          url: redactUrl(url),
          error: errText.slice(0, 200),
        });
      }
      if (streamed) {
        // 以完整响应体为权威来源解析（事件投递时序不影响最终内容）；无 data: 行则按 JSON 解析
        const parsed = parseSseChunks(initialSseState(), b64ToUtf8(streamed.bodyBase64));
        if (streamed.status < 400 || parsed.sawData) {
          res = streamed;
          sse = parsed;
          // 最终计数以完整响应体解析为准（不依赖事件是否全部送达）
          opts.onDelta?.({ contentChars: parsed.content.length, reasoningChars: parsed.reasoning.length });
        } else {
          // 流式请求被网关拒绝（如不支持 stream_options）：整包重发一次
          log.warn("api", "流式请求返回错误状态，回退整包请求重发一次", {
            url: redactUrl(url),
            status: streamed.status,
          });
        }
      }
    }
    if (!res) {
      res = await tauri.http(transportArgs(false), opts.signal ?? activeAbortSignal());
      sse = undefined;
    }
    const text = b64ToUtf8(res.bodyBase64);
    if (res.status >= 500 || res.status === 429) {
      log.warn("api", `chatCompletion HTTP ${res.status}`, { url: redactUrl(url), raw: text.slice(0, 600) });
      throw httpStatusError(res.status, `HTTP ${res.status}`);
    }
    if (res.status >= 400) {
      log.error("api", `LLM HTTP 错误 ${res.status}`, { url: redactUrl(url), raw: text.slice(0, 1000) });
      let message = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: unknown } };
        const errorMessage = parsed?.error?.message;
        if (typeof errorMessage === "string" && errorMessage.trim()) message = errorMessage.trim();
      } catch {
        /* 非 JSON 错误体 */
      }
      if (/model.{0,20}(?:unavailable|not found|does not exist)|模型.{0,12}(?:不可用|不存在)/i.test(message)) {
        message += "（该模型当前可能不可用，请在 LLM 模型下拉框换一个，如 deepseek-v4-pro / minimax-m3）";
      }
      if (/requires explicit opt.?in|opt.?in.{0,30}(data|quality)|collects data/i.test(message)) {
        message += "（该模型要求先在服务商页面点同意「数据用于改进质量」才能调用：用浏览器打开报错里的链接完成 opt-in 后重试；或换一个不需要 opt-in 的模型/通道）";
      }
      // max_tokens/max_completion_tokens 过大的 400（如 "max_tokens is too large"、
      // "max_completion_tokens must be less than..."）：给出可执行的修复入口。
      // 仅追加文案，不改错误分类（仍由 classifyError 按 invalid_param 硬失败）。
      if (/max_(?:completion_)?tokens/i.test(message)
        && /too large|too big|must be less|less than|exceed|maximum|allowed|too many|过大|超出|上限/i.test(message)) {
        message += "（该模型的最大输出小于当前设置：请在「API 配置 > 该通道 > 最大输出 token」调小后重试）";
      }
      // 「匿名/未知模型」自动学习最大输出：厂商 400 报文常带出真实上限数字。
      // 解析到就把上限挂到错误上，交由 runOnce 记录并降级重试一次（仅 4xx；5xx 已在上方抛出）。
      const maxTokensLimit = parseMaxTokensLimitFromError(text);
      // 状态码必须挂到 Error 上：与 universal.ts 的 httpStatusError 同口径。上层
      // classifyError(e, status) 走「状态码 + 文本」双信号分类，不带 status 会退化成
      // 纯文本匹配——而纯文本只覆盖 /400|404/ 两个码，422/402/409/415 等会被判成
      // unknown 并按网络错误退避重试 4 次（1+10+20+30=61s），对注定失败的请求反复计费。
      if (maxTokensLimit !== undefined) {
        const limitError = new Error(`LLM 返回错误 ${res.status}: ${message}`) as Error & { maxTokensLimit?: number };
        limitError.maxTokensLimit = maxTokensLimit;
        (limitError as Error & { status?: number }).status = res.status;
        throw limitError;
      }
      const httpError = new Error(`LLM 返回错误 ${res.status}: ${message}`) as Error & { status?: number };
      httpError.status = res.status;
      throw httpError;
    }

    log.info("api", "LLM 响应返回", {
      url: redactUrl(url),
      status: res.status,
      bodyLen: text.length,
      body: text.slice(0, 600),
    });
    let data: any;
    if (sse?.sawData) {
      // 流式：把 SSE 累积结果归一成与整包响应完全相同的结构（后续校验/升级/续写逻辑完全复用）
      data = {
        choices: [
          {
            message: { content: sse.content, reasoning_content: sse.reasoning },
            finish_reason: sse.finishReason,
          },
        ],
        usage: {
          prompt_tokens: sse.promptTokens,
          completion_tokens: sse.completionTokens,
          completion_tokens_details: { reasoning_tokens: sse.reasoningTokens },
        },
      };
      log.debug("api", "chatCompletion 流式解析完成", {
        contentLen: sse.content.length,
        reasoningLen: sse.reasoning.length,
        finishReason: sse.finishReason ?? "?",
        done: sse.done,
      });
      if (!sse.finishReason) {
        // 网关只回 delta、不带 finish_reason 时，「截断/正常停止」就无从判定：
        // 记一条 warn 并带上报文尾部，便于直接确认网关是否真的不发该字段。
        log.warn("api", "流式响应未带 finish_reason（无法判定截断/停止）", {
          done: sse.done,
          contentLen: sse.content.length,
          reasoningLen: sse.reasoning.length,
          tail: text.slice(-400),
        });
      }
    } else {
      try {
        data = JSON.parse(text);
      } catch {
        log.error("api", "chatCompletion 响应不是合法 JSON", { textHead: text.slice(0, 300) });
        throw new Error(`LLM 响应不是合法 JSON: ${text.slice(0, 300)}`);
      }
    }
    const providerError = extractProviderBaseError(data);
    if (providerError) {
      log.error("api", "chatCompletion 厂商返回业务错误", { providerError });
      throw new Error(`LLM 返回错误: ${providerError}`);
    }
    // 1317：choices[0] 未校验（null 即 TypeError→unknown→默认再打 4 次付费）。
    // 类型守卫 + 结构非法按 400 硬错（classifyError→invalid_param，不重试）。
    const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
    if (!firstChoice || typeof firstChoice !== "object") {
      log.error("api", "chatCompletion 响应缺少 choices", { data: JSON.stringify(data).slice(0, 400) });
      throw httpStatusError(400, `LLM 响应结构非法（缺少 choices）：${JSON.stringify(data).slice(0, 200)}`);
    }
    const choiceMessage = (firstChoice as { message?: unknown }).message;
    if (choiceMessage !== undefined && (choiceMessage === null || typeof choiceMessage !== "object")) {
      log.error("api", "chatCompletion 响应 message 非法", { data: JSON.stringify(data).slice(0, 400) });
      throw httpStatusError(400, `LLM 响应结构非法（message 非对象）：${JSON.stringify(data).slice(0, 200)}`);
    }
    const message = (choiceMessage ?? {}) as { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };
    const rawContent = typeof message.content === "string" ? message.content : "";
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
    const toolCalls: ToolCall[] | undefined = Array.isArray(message.tool_calls)
      ? (message.tool_calls as unknown[]).filter(
          (tc: unknown) =>
            !!tc && (tc as ToolCall).type === "function" && !!(tc as ToolCall).function?.name,
        ) as ToolCall[]
      : undefined;
    const finishReason = (firstChoice as { finish_reason?: unknown }).finish_reason as string | undefined;
    return {
      rawContent,
      reasoning,
      toolCalls,
      finishReason,
      promptTokens: (data.usage?.prompt_tokens as number | undefined) ?? 0,
      completionTokens: (data.usage?.completion_tokens as number | undefined) ?? 0,
      // 思考型模型会报告思维链 token 数（OpenAI 兼容字段）：用于把被思考吃掉的预算精确补回来
      reasoningTokens: (data.usage?.completion_tokens_details?.reasoning_tokens as number | undefined) ?? 0,
    };
  };

  // 1302：升级循环在 withRetry 之外——每次重试重打同一预算（重复计费）的问题由此避免，
  // 预算记账与实际发出的请求对齐。
  const retryOpts = {
    signal: opts.signal,
    timeoutRetries: opts.timeoutRetries,
    // B93：退避等待可被中止；重试同时透出给调用方打进度（否则 300s 超时 ×4 次重试全程静默）
    onRetry: opts.onEvent
      ? (attempt: number, delayMs: number, e: unknown) =>
          opts.onEvent!({
            kind: "retry",
            attempt,
            delayMs,
            message: `请求失败，${delayMs / 1000}s 后重试（第 ${attempt} 次）：${String(e instanceof Error ? e.message : e).slice(0, 120)}`,
          })
      : undefined,
  };
  // 文本请求限流（按 API 隔离，默认 3、上限 8，见 llmLimiterFor；此前注释误写“并发 1 串行”已纠正）
  return llmLimiterFor(cfg).run(async () => {
    const cacheKey = maxTokensLimitKey(cfg);
    // 已学到的上限只影响 max_tokens：进入时先 clamp，避免同一模型每次都撞 400。
    const clampToKnownLimit = (value: number): number => {
      const known = learnedMaxTokensLimits.get(cacheKey);
      return known !== undefined ? Math.min(value, known) : value;
    };
    let degradedOnce = false;
    const runOnce = async (budget: number): Promise<Awaited<ReturnType<typeof perform>>> => {
      try {
        return await withRetry(() => perform(budget), retryOpts);
      } catch (e) {
        // 「匿名/未知模型」：4xx 报文解析出上限且当前预算确实超了 → 记录并降级重试一次。
        // 仍失败则原样抛出（degradedOnce 保证不无限重试）。
        const limit = (e as { maxTokensLimit?: number }).maxTokensLimit;
        if (typeof limit !== "number" || budget <= limit || degradedOnce) throw e;
        degradedOnce = true;
        learnedMaxTokensLimits.set(cacheKey, limit);
        log.warn("api", "max_tokens 超限，按厂商上限自动降级重试", { from: budget, to: limit });
        opts.onEvent?.({
          kind: "escalate",
          attempt: 1,
          message: `max_tokens 超限，按厂商上限 ${limit} 自动降级重试`,
        });
        return await withRetry(() => perform(limit), retryOpts);
      }
    };
    let budget = clampToKnownLimit(contentBudget);
    let response = await runOnce(budget);
    // 升级重试（仅 content 为空且 finishReason=length → 预算被推理思考耗尽时放大）：
    // 截断但非空的响应（含残缺 JSON）直接返回，由 chatJson 的续写循环分段取回——
    // 若在这里放大预算重发，慢后端上更大的单次输出更注定超时（第 2 章 300s 事件复盘）。
    const seenBudgets = new Set<number>([budget]);
    for (let i = 1; i <= MAX_ESCALATIONS; i++) {
      if (!shouldEscalateBudget(response.finishReason, response.rawContent)) break;
      // 放大后的预算又被思考耗尽 → 思考量随预算一起膨胀、正文永远分不到预算：
      // 再放大只会更慢更贵（实测 8K→18K→28K→35K 全空）。第 1 次给足机会（思考有界的模型靠它救回），
      // 从第 2 次起按「是否又被思考耗尽」判定停手。
      if (i >= 2 && escalationFutile(budget, response)) {
        log.warn("api", "预算放大后仍被思考耗尽（思考量随预算膨胀），停止继续放大", {
          budget,
          reasoningTokens: response.reasoningTokens,
          reasoningLen: response.reasoning.length,
        });
        opts.onEvent?.({
          kind: "escalate",
          attempt: i,
          finishReason: response.finishReason,
          contentLen: response.rawContent.length,
          message: `放大到 ${budget} 后输出仍为空且再次被思考耗尽，判断该模型思考量随预算膨胀，停止继续放大`,
        });
        break;
      }
      const next = clampToKnownLimit(Math.min(MAX_OUTPUT_TOKENS, nextBudgetAfterThinking(budget, response, contentBudget)));
      if (next <= budget || seenBudgets.has(next)) break;
      seenBudgets.add(next);
      log.warn("api", "输出为空且被截断（思考耗尽输出预算），按思考量放大 max_tokens 重试", {
        from: budget,
        to: next,
        reasoningLen: response.reasoning.length,
        reasoningTokens: response.reasoningTokens,
      });
      opts.onEvent?.({
        kind: "escalate",
        attempt: i,
        finishReason: response.finishReason,
        contentLen: response.rawContent.length,
        message: `首轮输出为空（预算被思考耗尽），放大输出预算至 ${next} 重试（第 ${i} 次升级）`,
      });
      budget = next;
      response = await runOnce(budget);
    }

    // 升级耗尽后仍为空、且思考再次吃光预算：给出可执行的报错，
    // 而不是让下游报「JSON 解析失败」并再打 2 次付费修复请求。
    if (shouldEscalateBudget(response.finishReason, response.rawContent) && escalationFutile(budget, response)) {
      log.error("api", "模型把全部输出预算用于思考，正文为空", {
        budget,
        reasoningTokens: response.reasoningTokens,
        reasoningLen: response.reasoning.length,
      });
      throw httpStatusError(
        400,
        `模型把全部输出预算用于思考，正文一个字都没出（已放大到 ${budget} tokens 仍被思考耗尽）。请改用非思考（非推理）模型，或在服务商侧关闭该模型的思考/推理（thinking / reasoning）开关后重试`,
      );
    }

    let content = response.rawContent;
    // 推理型模型可能把答案写进 reasoning_content，content 为空时回退读取。
    if (!content.trim() && response.reasoning.trim()) {
      const candidate = reasoningFallbackContent(response.reasoning, !!opts.json);
      if (candidate) {
        log.warn("api", "message.content 为空，已回退使用 reasoning_content", {
          reasoningLen: response.reasoning.length,
          finishReason: response.finishReason ?? "?",
        });
        content = candidate;
        log.info("api", "reasoning_content 中提取到 JSON", {
          reasoningLen: response.reasoning.length,
          candidateLen: candidate.length,
        });
      } else {
        // 关键：绝不把整段思考当「正文」回填——那会把「模型只思考没产出」伪装成「JSON 解析失败」，
        // 再触发一次昂贵的「修复」长思考（实测 MiMo 深度思考 6 分钟只出思考、正文为空）。
        log.warn("api", "message.content 为空，且思考内容里没有可用的 JSON（模型只思考未产出正文）", {
          reasoningLen: response.reasoning.length,
          finishReason: response.finishReason ?? "?",
        });
      }
    }
    const finishReason = response.finishReason;
    const promptTokens = response.promptTokens;
    const completionTokens = response.completionTokens;
    const toolCalls = response.toolCalls;
    opts.onUsage?.(promptTokens, completionTokens);
    done(`pt=${promptTokens} ct=${completionTokens} fr=${finishReason ?? "?"}${toolCalls?.length ? ` tools=${toolCalls.length}` : ""}`);
    log.debug("api", "chatCompletion 成功", {
      promptTokens,
      completionTokens,
      finishReason,
      toolCalls: toolCalls?.map((t) => t.function.name),
      contentLen: content.length,
      contentHead: content.slice(0, 120),
    });
    return { content, promptTokens, completionTokens, finishReason, toolCalls };
  }); // 限流器内：升级循环已在 withRetry 之外，单次 perform 独立重试（1302）
}

/**
 * 括号平衡扫描（含字符串/转义感知）：从首个 `{` 起返回首个完整 JSON 对象子串。
 * 找不到（无花括号，或对象被截断没闭合）返回 null。
 */
export function sliceFirstJsonObject(text: string): string | null {
  const cleaned = text.replace(/```json|```/g, "");
  const start = cleaned.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return cleaned.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 剥离混在正文里的思考块（推理模型未走独立 reasoning 通道时常见，如 MiniMax-M3）。
 * 成对 `<think ...> ... </think ...>` 整块移除；未闭合的 `<think>` 起头视为"其后全是思考"，一并剪掉。
 * 只在 json 模式的提取前调用，不改普通正文的既有语义。
 */
function stripThinkBlocks(text: string): string {
  const out = text.replace(/<think\b[^>]*>[\s\S]*?<\/think[^>]*>/gi, "");
  const open = out.search(/<think\b[^>]*>/i);
  if (open >= 0) return out.slice(0, open);
  return out;
}

export function extractJson(text: string): unknown {
  const cleaned = stripThinkBlocks(text).replace(/```json|```/g, "").trim();

  // 尝试直接解析
  try {
    return JSON.parse(cleaned);
  } catch {
    /* fallthrough */
  }

  // 首个完整对象提取（括号平衡，容忍前后闲聊/第二个对象/尾巴文字；
  // 以前的 indexOf("{")+lastIndexOf("}") 切片会把尾巴吞进来，
  // 报 "Unexpected non-whitespace character after JSON"）
  const first = sliceFirstJsonObject(cleaned);
  if (first) {
    try {
      return JSON.parse(first);
    } catch {
      /* fallthrough */
    }
    // 常见损坏修复：去掉对象/数组末尾的尾随逗号后重试（截断时很常见）
    const repaired = first
      .replace(/,\s*([\]}])/g, "$1")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    try {
      return JSON.parse(repaired);
    } catch {
      /* fallthrough */
    }
  }
  // 末位对象回退：思考块里带半截 JSON 片段（首个 `{` 因此切错位置）而真 JSON 在末尾时，
  // "首个完整对象"路径会解析失败——退回与 reasoning 字段同一套末位扫描，抠最后一个可解析对象。
  const fromEnd = extractJsonFromMixed(cleaned);
  if (fromEnd) return JSON.parse(fromEnd);
  throw new Error("无法从响应中提取合法 JSON");
}

/** 预算升级判定（纯函数，供单测）：仅「被截断且内容为空」时升级
 *  （推理模型的思考耗尽了输出预算、答案一个字没出，加大预算才有意义）；
 *  截断但有内容的响应一律不升级——由续写循环分段取回，又小又快。 */
export function shouldEscalateBudget(finishReason: string | undefined, rawContent: string): boolean {
  return finishReason === "length" && !rawContent.trim();
}

/**
 * 思考耗尽预算后下一次该给多大（纯函数，供单测；不针对任何特定模型）：
 * 至少「本次思考量 + 期望正文预算 + 余量」，让正文真正拿到预算；
 * 模型未报告 reasoning_tokens 时按 reasoning 文本长度估算；再兜底至少比上次多 8000。
 */
export function nextBudgetAfterThinking(
  prevBudget: number,
  resp: { reasoningTokens?: number; reasoning?: string },
  contentBudget: number,
): number {
  const reasoningUsed = reasoningTokensUsed(resp);
  const want = reasoningUsed + Math.max(1, contentBudget) + 1024;
  return Math.max(prevBudget + 8000, want);
}

/**
 * 从思考内容里抠 JSON 作为回退正文（纯函数，供单测）。
 * json 模式只接受「真的抠出 JSON」的情况；抠不到就返回空串——
 * 把整段思考当正文回填只会把「模型只思考没产出」伪装成「JSON 解析失败」，
 * 然后触发一轮同样昂贵的「修复」长思考（实测 MiMo 深度思考 6 分钟只出思考、正文为空）。
 * 非 json 模式维持旧行为（整段思考即答复）。
 */
export function reasoningFallbackContent(reasoning: string, json: boolean): string {
  if (!json) return reasoning;
  // json 模式只接受「真的抠出 JSON」：抠不到返回空串，让上层走「模型只思考没产出」的
  // EmptyContentError，而不是把整段思考当正文回填后触发一轮同样昂贵的「修复」长思考。
  return extractJsonFromMixed(reasoning) ?? "";
}

/** 本次响应实际用于思考的 token 数（纯函数，供单测）：优先取服务端报告，
 *  缺失时按 reasoning 文本估算（中文约 1.5 字符/token，这里取 2 作保守上限，宁可多留）。 */
export function reasoningTokensUsed(resp: { reasoningTokens?: number; reasoning?: string }): number {
  const reported = typeof resp.reasoningTokens === "number" && resp.reasoningTokens > 0 ? resp.reasoningTokens : 0;
  const estimated = Math.ceil((resp.reasoning ?? "").length / 2);
  return Math.max(reported, estimated);
}

/**
 * 再放大预算是否已无意义（纯函数，供单测）：本轮预算又被思考耗尽（≥95%），
 * 说明思考量随预算一起膨胀——正文永远分不到预算，再放大只会更慢更贵（实测 8K→18K→28K→35K 全空）。
 * 阈值取 95%：思考量明显小于预算却仍无正文属其它故障（如服务端吞掉 content），不在此拦截。
 */
export function escalationFutile(budget: number, resp: { reasoningTokens?: number; reasoning?: string }): boolean {
  return budget > 0 && reasoningTokensUsed(resp) >= budget * 0.95;
}

/**
 * 从「思考过程 + JSON 混排」的文本里提取最后一个合法的 JSON。
 * 推理型模型（deepseek 系列）的 reasoning_content 通常是：思考文字 + 末尾一个完整 JSON。
 * 策略：从文本末尾向前找闭合符，再向后做括号平衡扫描定位匹配的开括号，尝试 JSON.parse。
 */
function extractJsonFromMixed(text: string): string | null {
  const cleaned = text.replace(/```json|```/g, "");
  const endIndexes: number[] = [];
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const ch = cleaned[i];
    if (ch === "}" || ch === "]") {
      endIndexes.push(i);
      if (endIndexes.length >= 5) break;
    }
  }
  for (const endIdx of endIndexes) {
    // 从闭合符向左做括号平衡扫描，找到与之匹配的开括号（正确嵌套，不会错配内层）
    let depth = 1;
    let startIdx = -1;
    for (let i = endIdx - 1; i >= 0; i--) {
      const ch = cleaned[i];
      if (ch === "}" || ch === "]") depth++;
      else if (ch === "{" || ch === "[") {
        depth--;
        if (depth === 0) {
          startIdx = i;
          break;
        }
      }
    }
    if (startIdx < 0) continue;
    const candidate = cleaned.slice(startIdx, endIdx + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // 尝试修复尾随逗号
      try {
        const repaired = candidate
          .replace(/,\s*([\]}])/g, "$1")
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
        JSON.parse(repaired);
        return repaired;
      } catch {
        /* 继续找下一个候选 */
      }
    }
  }
  // 抠不到就返回 null（而不是原文本）：调用方此前拿「返回值 === 入参」当「没抠到」的哨兵，
  // 但本函数开头会剥掉 ```json 围栏，只要思考里出现过围栏这个等式就恒为 false —— 于是
  // 整段思考被当成正文回填，或把思考里半截 JSON 片段（{"id": 1}）当正文交给 JSON.parse，
  // 绕过「模型只思考没产出」的 EmptyContentError 兜底。显式 null 让判空不再依赖字符串相等。
  return null;
}

/** 续写判定（纯函数，供单测）：finish=length 且轮次未超即续写；从第 2 次续写起，
 *  本轮新增内容低于下限视为模型停滞，停止续写走解析/修复，避免无限续写小片段烧钱。 */
export function shouldContinueJson(
  finishReason: string | undefined,
  continueCount: number,
  maxContinue: number,
  newContentLen: number,
  minProgress: number,
): boolean {
  if (finishReason !== "length" || continueCount >= maxContinue) return false;
  if (minProgress > 0 && continueCount >= 1 && newContentLen < minProgress) return false;
  return true;
}

export async function chatJson<T>(
  cfg: ApiConfig,
  system: string,
  user: string,
  opts: ChatOptions = {},
): Promise<T> {
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];

  const maxContinue = opts.maxContinue ?? 3;
  const maxRepair = opts.maxRepair ?? 2;
  // 全局请求预算（B91）：「截断续写 × 预算升级 × JSON 修复」曾可相乘成几十次付费调用；
  // 默认 6 次封顶（≈1 次主调用 + 3 次续写 + 2 次修复），预算升级的重试也计入。
  const requestBudget = { used: 0, max: opts.requestBudget?.max ?? 6 };
  let continueCount = 0;
  let repairCount = 0;
  let requestCount = 0;
  let accumulated = "";

  for (;;) {
    const { content, finishReason } = await chatCompletion(cfg, messages, { ...opts, json: true, requestBudget });
    requestCount++;
    accumulated += content;
    opts.onEvent?.({ kind: "response", attempt: requestCount, finishReason, contentLen: content.length, accumulatedLen: accumulated.length });

    // 输出因长度上限被截断 → 请求模型从中断处续写（生成多少、下轮接着往后补，不设总量天花板）
    // 本轮正文为空时绝不续写：finish_reason=length 且 content 为空时 shouldContinueJson 恒为 true
    // （minProgress 守卫在 continueCount<1 时不生效），于是空响应会被「续写」最多 3 次，
    // 每次都是一整轮付费调用（内部还会重跑预算放大循环），而下面 1388 的注释明确要求
    // 这种情况立刻抛 EmptyContentError。空产出直接放行到下面的空产出分支。
    if (content.trim() && shouldContinueJson(finishReason, continueCount, maxContinue, content.length, opts.minContinueProgress ?? 0)) {
      continueCount++;
      log.warn("api", "JSON 输出被截断，请求续写", { accumulatedLen: accumulated.length, attempt: continueCount });
      opts.onEvent?.({ kind: "continue", attempt: continueCount, finishReason, contentLen: content.length, accumulatedLen: accumulated.length });
      messages.push({ role: "assistant", content });
      messages.push({
        role: "user",
        content: "你的上一轮 JSON 输出因长度限制被截断。请只输出缺失的剩余 JSON 部分（严格从中断处继续，不要重复已输出的内容，不要任何解释文字）。",
      });
      continue;
    }
    // 停滞可见：仍被截断但新增内容过少（或轮次用尽），不再续写，直接走解析/修复，避免静默烧钱
    if (finishReason === "length") {
      log.warn("api", "输出仍被截断但停止续写（新增过少或轮次用尽），转解析", {
        accumulatedLen: accumulated.length,
        contentLen: content.length,
        continueCount,
      });
      opts.onEvent?.({ kind: "escalate", attempt: continueCount, message: "输出仍被截断但新增过少，停止续写转解析" });
    }

    // 空产出（模型只思考/整体空响应）不要去「修复」：修复只会让它再想一遍（实测一次 6 分钟），
    // 而且没有任何可解析的内容可修。抛可识别的 EmptyContentError（不挂 status）：
    // 既不触发 chatJson 内部的续写/修复，也不被 withRetry 当 unknown 退避重试；
    // 由上层（剧本 genOnePart）按独立计数原样重发，仍失败再拆小。
    if (!accumulated.trim()) {
      // repetition_truncation 是部分厂商在模型思考/输出陷入重复时给出的截断原因（OpenAI 兼容字段，
      // 实测 opencode.ai 网关：思考 23 万字后输出被掐、正文 0 字）：不是"长度上限"，不能续写/放大预算，
      // 重发同请求（思考具有随机性）或拆小任务才是正解。
      const repetition = /repetition/i.test(finishReason ?? "");
      log.error("api", repetition ? "模型输出陷入重复被截断" : "模型没有输出任何正文内容", {
        finishReason: finishReason ?? "?",
        requestCount,
        continueCount,
      });
      throw repetition
        ? new EmptyContentError("模型输出陷入重复被截断（repetition_truncation），正文为空")
        : new EmptyContentError("模型本次没有输出任何正文（只产生了思考内容，可能是思考过长或流被截断）");
    }

    try {
      return extractJson(accumulated) as T;
    } catch (e) {
      if (repairCount < maxRepair) {
        repairCount++;
        log.warn("api", "JSON 解析失败，请求模型修复", {
          error: e instanceof Error ? e.message.slice(0, 200) : String(e),
          attempt: repairCount,
        });
        opts.onEvent?.({ kind: "repair", attempt: repairCount, accumulatedLen: accumulated.length });
        accumulated = "";
        messages.push({ role: "assistant", content });
        messages.push({
          role: "user",
          content: "你上一轮输出的 JSON 无法解析。请重新输出完整、严格合法的 JSON（不要 markdown 代码块，不要任何解释文字）。",
        });
        continue;
      }
      log.error("api", "JSON 解析失败（重试耗尽）", {
        error: e instanceof Error ? e.message : String(e),
        accumulatedLen: accumulated.length,
      });
      throw e;
    }
  }
}
/** 视觉问答：把图片(base64) + 文本发给多模态模型，返回文本回复（供图像自检用；可选附一张参考图做一致性对比） */
export async function chatVision(
  cfg: ApiConfig,
  system: string,
  userText: string,
  imageB64: string,
  opts: VisionChatOptions = {},
  references: ImageReference[] = [],
): Promise<string> {
  if (!configIsUsable(cfg, "vision")) {
    throw new VisionApiError("图像识别 API 未配置或不可用", "VISION_CONFIGURATION_INVALID");
  }
  // B93：中止信号优先——已中止不再构造请求（视觉请求同样按次计费）
  if (opts.signal?.aborted) throw new Error("已中止");
  const base = normalizeBaseUrl(cfg.baseUrl, (cfg.extra?.pathPrefix as string) || undefined);
  const done = log.time("api", `chatVision ${cfg.model}`);
  log.debug("api", "chatVision 请求", {
    base,
    model: cfg.model,
    apiKey: maskKey(cfg.apiKey),
    imageB64Len: imageB64.length,
    referenceCount: references.length,
    userTextLen: userText.length,
  });
  const imageParts: { type: "image_url"; image_url: { url: string } }[] = [
    { type: "image_url", image_url: { url: imageDataUrl(imageB64, opts.imageMime) } },
  ];
  const rolePriority = { identity: 0, style: 1, structure: 2 } as const;
  const orderedReferences = references
    .map((reference, index) => ({ reference, index }))
    .sort((left, right) => rolePriority[left.reference.role] - rolePriority[right.reference.role] || left.index - right.index);
  for (const { reference } of orderedReferences) {
    imageParts.push({ type: "image_url", image_url: { url: referenceDataUrl(reference) } });
  }
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          ...imageParts,
        ],
      },
    ],
    temperature: opts.temperature ?? 0.1,
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;

  // 视觉请求与文本请求共享全局串行限流，避免并发打爆网关
  const chatUrl = joinApiPath(base, "/chat/completions");
  const content = await llmLimiterFor(cfg).run(() => withRetry(async () => {
    const res = await tauri.http({
      method: "POST",
      url: chatUrl,
      headers: headersFor(cfg),
      body: JSON.stringify(body),
      timeoutSecs: opts.timeoutSecs ?? 120,
      // #1411：显式放行才透传 allowLan（默认关闭）
      allowLan: lanFlag(cfg),
    } as unknown as Parameters<typeof tauri.http>[0], opts.signal ?? activeAbortSignal());
    if (res.status >= 500 || res.status === 429) {
      log.error("api", `chatVision 服务端错误 ${res.status}`, { url: redactUrl(chatUrl), model: cfg.model });
      throw httpStatusError(res.status, `HTTP ${res.status}`);
    }
    if (res.status >= 400) {
      const raw = b64ToUtf8(res.bodyBase64);
      log.error("api", `chatVision 失败 ${res.status}`, {
        url: redactUrl(chatUrl),
        model: cfg.model,
        apiKey: maskKey(cfg.apiKey),
        raw: raw.slice(0, 600),
      });
      throw visionHttpError(res.status, raw);
    }
    const text = b64ToUtf8(res.bodyBase64);
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      log.error("api", "chatVision 响应不是合法 JSON", { model: cfg.model, textHead: text.slice(0, 400) });
      throw new VisionApiError(`图像识别 API 响应不是合法 JSON: ${text.slice(0, 300)}`, "VISION_RESPONSE_INVALID");
    }
    const providerError = extractProviderBaseError(data);
    if (providerError) {
      log.error("api", "chatVision 厂商返回业务错误", { model: cfg.model, providerError, raw: text.slice(0, 400) });
      throw new VisionApiError(`图像识别 API 返回错误：${providerError}`, "VISION_CONFIGURATION_INVALID");
    }
    if (!data.choices || !data.choices.length) {
      log.error("api", "chatVision 响应缺少 choices", { model: cfg.model, raw: text.slice(0, 500) });
      throw new VisionApiError(`图像识别 API 响应缺少 choices: ${JSON.stringify(data).slice(0, 400)}`, "VISION_RESPONSE_INVALID");
    }
    // 1317：choices[0] 可能为 null，?. 守卫避免 TypeError→unknown→无谓重试。
    const c = (data.choices[0] as { message?: { content?: unknown } } | null | undefined)?.message?.content ?? "";
    const usage = data.usage || {};
    opts.onUsage?.(usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0);
    const reply = typeof c === "string" ? c : JSON.stringify(c);
    if (!reply.trim()) {
      log.error("api", "chatVision 返回空白内容", { model: cfg.model, raw: text.slice(0, 300) });
      throw new VisionApiError("图像识别 API 返回了空白内容", "VISION_RESPONSE_INVALID");
    }
    if (VISION_REFUSAL.test(reply)) {
      log.error("api", "chatVision 模型拒绝看图", { model: cfg.model, reply: reply.slice(0, 300) });
      throw new VisionApiError(`当前模型无法识别图片：${reply.slice(0, 120)}`, "VISION_CAPABILITY_UNSUPPORTED");
    }
    log.debug("api", "chatVision 成功", {
      model: cfg.model,
      replyHead: reply.slice(0, 160),
      replyLen: reply.length,
      promptTokens: usage.prompt_tokens ?? 0,
      completionTokens: usage.completion_tokens ?? 0,
    });
    return reply;
  }, { signal: opts.signal }));  // B93：视觉请求的重试退避同样可被中止
  done(`len=${content.length}`);
  return content;
}

export async function generateImage(
  cfg: ApiConfig,
  prompt: string,
  opts: { references?: ImageReference[]; size?: string; seed?: number; negativePrompt?: string; transparentBackground?: boolean } = {},
): Promise<{ dataB64: string; mime: string }> {
  const tpl = resolveImageTemplate(cfg);
  const capabilities = resolveImageModelCapabilities(cfg);
  const references = routeImageReferences(cfg, opts.references ?? []);
  const [w, h] = (opts.size ?? "1024x1024").split("x").map((n) => parseInt(n, 10));
  // 透明底：调用方（core/images.ts）已经判定过「用户开关 + 该线路未被实测否决」，
  // 这里再守一道模板能力——模板没声明 supportsTransparentBackground 就不带参数，
  // 否则给不支持的线路塞 background/output_format 会让整条线路 400。
  const transparentBackground = opts.transparentBackground === true && tpl.supportsTransparentBackground === true;
  const done = log.time("api", `generateImage ${cfg.model}`);
  log.debug("api", "generateImage 请求", {
    base: normalizeBaseUrl(cfg.baseUrl),
    model: cfg.model,
    protocol: protocolForConfig(cfg, "image"),
    apiKey: maskKey(cfg.apiKey),
    size: opts.size,
    seed: capabilities.supportsSeed ? opts.seed : undefined,
    referenceRoles: references.map((reference) => reference.role),
    transparentBackground,
    promptHead: prompt.slice(0, 120),
  });
  try {
    if (references.length && isOfficialOpenAIImage(cfg)) {
      // The edits transport uses this module's limiter; load it only after module initialization.
      const { editImageWithReferences, supportsImageEdits } = await import("./imageEdits");
      if (supportsImageEdits(cfg.model)) {
        const edited = await editImageWithReferences(cfg, {
          prompt, width: w, height: h, transparentBackground,
        }, references);
        done(`b64len=${edited.dataB64.length}`);
        return edited;
      }
    }
    // 图片请求限流（按 API 隔离）：任务并发再高，实际同时发往该图片 API 的请求数也受其自身并发配置限制，
    // 避免多个 worker 同时打爆服务端并发上限（429 Too Many Requests）。
    const r = await imageLimiterFor(cfg).run(() => unifiedImage(cfg, tpl, {
      prompt,
      width: w,
      height: h,
      references,
      referenceEncoding: capabilities.referenceEncoding,
      seed: capabilities.supportsSeed ? opts.seed : undefined,
      negativePrompt: opts.negativePrompt,
      transparentBackground,
    }));
    done(`b64len=${r.dataB64.length}`);
    log.debug("api", "generateImage 成功", { dataB64Len: r.dataB64.length, mime: r.mime });
    return r;
  } catch (e) {
    log.error("api", "generateImage 失败", { error: e instanceof Error ? e.message : e });
    throw e;
  }
}

export async function ttsSpeech(
  cfg: ApiConfig,
  text: string,
  voice: string,
  timeoutSecs = 120,
  perLine?: { speed?: number; ttsEmotion?: string },
): Promise<{ dataB64: string; mime: string }> {
  const tpl = resolveTemplate(cfg) ?? getTemplate("openai-tts")!;
  const done = log.time("api", `ttsSpeech ${cfg.model} ${voice}`);
  log.debug("api", "ttsSpeech 请求", {
    base: normalizeBaseUrl(cfg.baseUrl),
    model: cfg.model,
    protocol: protocolForConfig(cfg, "tts"),
    apiKey: maskKey(cfg.apiKey),
    voice,
    textLen: text.length,
    textHead: text.slice(0, 80),
  });
  try {
    // 1317：timeoutSecs 此前被忽略（参数名 _timeoutSecs 从未使用），现透传给统一通道。
    const r = await unifiedTts(cfg, tpl, { text, voice, speed: perLine?.speed, ttsEmotion: perLine?.ttsEmotion }, { timeoutSecs });
    // MiniMax 支持 mp3/wav/flac：mime 按用户配置的输出格式修正，避免扩展名/类型判断错误
    const fmt = ((cfg.extra as Record<string, unknown> | undefined)?.ttsFormat as string | undefined) ?? "";
    const mime = fmt === "wav" ? "audio/wav" : fmt === "flac" ? "audio/flac" : r.mime;
    done(`b64len=${r.dataB64.length}`);
    log.debug("api", "ttsSpeech 成功", { dataB64Len: r.dataB64.length, mime });
    return { dataB64: r.dataB64, mime };
  } catch (e) {
    log.error("api", "ttsSpeech 失败", { error: e instanceof Error ? e.message : e });
    throw e;
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, payload.length);
  const crcData = new Uint8Array(typeBytes.length + payload.length);
  crcData.set(typeBytes, 0);
  crcData.set(payload, typeBytes.length);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(crcData));
  const out = new Uint8Array(12 + payload.length);
  out.set(length, 0);
  out.set(typeBytes, 4);
  out.set(payload, 8);
  out.set(crc, 8 + payload.length);
  return out;
}

function b64FromBytes(data: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(data).toString("base64");
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) binary += String.fromCharCode(...data.subarray(i, i + chunk));
  return btoa(binary);
}

/** 生成纯色不透明 PNG（RGB 色彩类型，无 alpha），用于视觉连接测试 */
function solidColorPngBase64(hexColor: string, size = 64): string {
  const r = parseInt(hexColor.slice(1, 3), 16);
  const g = parseInt(hexColor.slice(3, 5), 16);
  const b = parseInt(hexColor.slice(5, 7), 16);
  const stride = size * 3 + 1;
  const raw = new Uint8Array(stride * size);
  for (let y = 0; y < size; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < size; x++) {
      const p = rowOffset + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  ihdr[8] = 8;
  ihdr[9] = 2; // 色彩类型：RGB（不带 alpha）
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = pngChunk("IHDR", ihdr);
  const idatChunk = pngChunk("IDAT", zlibSync(raw, { level: 0 }));
  const iendChunk = pngChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let offset = 0;
  png.set(signature, offset); offset += signature.length;
  png.set(ihdrChunk, offset); offset += ihdrChunk.length;
  png.set(idatChunk, offset); offset += idatChunk.length;
  png.set(iendChunk, offset);
  return b64FromBytes(png);
}

export function testLlm(cfg: ApiConfig): Promise<string> {
  return chatCompletion(cfg, [
    { role: "user", content: "请只回复两个字：正常" },
  ], { maxTokens: 8, temperature: 0 }).then((r) => r.content);
}

/** 64×64 纯品红测试图：比 1×1 更易于各视觉模型稳定识别 */
const VISION_TEST_PNG_B64 = solidColorPngBase64("#ff00ff", 64);
/**
 * 视觉连接测试只校验"模型确实看到了图"（返回了可感知的视觉内容），
 * 不校验具体颜色——各模型对同一颜色的命名差异很大（例如 MiniMax-M3 把品红说成 teal/blue/green）。
 * 命中任一颜色/可视描述词即通过。
 */
const VISION_GROUNDED = /magenta|fuchsia|pink|purple|violet|red|green|blue|yellow|orange|cyan|teal|brown|black|white|gray|grey|洋红|品红|粉红|紫|红|绿|蓝|黄|橙|青|褐|黑|白|灰/i;
/** 明确表示看不清/无法判断颜色的回答，说明模型没有真正看到图片，必须失败 */
const VISION_NOT_GROUNDED = /(?:cannot|can't|unable to|unable)\s+(?:see|identify|determine|tell|perceive)\s+(?:the\s+)?(?:color|colour|image)|看不清|无法.{0,4}(?:识别|辨认|确定).{0,4}(?:颜色|图像)|no\s+(?:visible\s+)?(?:color|colour)/i;

export async function testVision(cfg: ApiConfig): Promise<string> {
  log.info("api", "testVision 开始", {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    apiKey: maskKey(cfg.apiKey),
    testImage: "64x64 纯品红",
  });
  const description = (await chatVision(
    cfg,
    "You are testing image understanding. Describe only what is visibly present.",
    "Identify the exact visible color of this opaque square. Answer in one short sentence.",
    VISION_TEST_PNG_B64,
    { maxTokens: 40, temperature: 0 },
  )).trim();
  if (!description) {
    log.error("api", "testVision 未返回视觉描述", { model: cfg.model });
    throw new VisionApiError("图像识别 API 未返回视觉描述", "VISION_RESPONSE_INVALID");
  }
  if (!VISION_GROUNDED.test(description) || VISION_NOT_GROUNDED.test(description)) {
    log.error("api", "testVision 未给出可验证的视觉描述", { model: cfg.model, description });
    throw new VisionApiError(`图像识别未能给出可验证的视觉描述（模型可能没有真正看到图片）：${description.slice(0, 120)}`, "VISION_RESPONSE_INVALID");
  }
  log.info("api", "testVision 通过", { model: cfg.model, description: description.slice(0, 160) });
  return description;
}

export async function testTts(cfg: ApiConfig): Promise<void> {
  // 之前硬编码 "default"：MiniMax/OpenAI 的真实音色列表里没有它，测试连接必然失败。
  // 优先适配器模板音色，其次用户音色库第一个，最后才回退 "default"。
  const tplVoices = cfg.adapter ? (getTemplate(cfg.adapter)?.voices ?? []) : [];
  const lib = Array.isArray(cfg.extra?.voiceLibrary) ? (cfg.extra!.voiceLibrary as string[]) : [];
  const voice = tplVoices[0] || lib[0] || "default";
  const r = await ttsSpeech(cfg, "测试", voice, 60);
  if (!r.dataB64 || r.dataB64.length < 100) {
    throw new Error("TTS 返回数据异常");
  }
}

/**
 * 「测试连接」出图尺寸（B103）：旧实现硬编码 512x512，但官方与多数中转图像模型只接受 1024 档
 * （如 gpt-image 系列、DALL·E 3 最小 1024x1024），会把可用的线路误报成测试失败。
 * 已知模型能力表只描述参考图/seed，不含尺寸约束，这里统一取支持面最广的 1024x1024 作为探测尺寸。
 */
const CONNECTION_TEST_IMAGE_SIZE = "1024x1024";

/** 带参考图的能力探测：用一张纯色小图作为参考图请求图生图，成功说明该模型支持参考图/图生图 */
async function probeImageEditSupport(cfg: ApiConfig): Promise<{ ok: boolean; detail: string }> {
  // 1317：此前就地改共享 cfg.extra 并 finally 还原，并发 generate 会读到伪造能力。
  // 改为传 cfg 拷贝，探测的宽松能力只在本次探测内生效，不污染共享配置。
  const base = knownImageModelCapabilities(cfg.model) ?? { maxReferenceImages: 0, supportsSeed: false, supportsImageEdit: false, referenceEncoding: "raw-base64" as const };
  const probeCfg: ApiConfig = {
    ...cfg,
    extra: {
      ...(cfg.extra ?? {}),
      imageCapabilities: { ...base, supportsImageEdit: true, maxReferenceImages: 3 },
      imageCapabilitiesModel: cfg.model,
    },
  };
  try {
    const probe = await generateImage(
      probeCfg,
      "a simple red square next to the reference image, same style",
      { references: [{ role: "structure", required: true, dataB64: VISION_TEST_PNG_B64, mime: "image/png" }], size: CONNECTION_TEST_IMAGE_SIZE },
    );
    if (!probe.dataB64 || probe.dataB64.length < 500) {
      return { ok: false, detail: "返回数据异常" };
    }
    return { ok: true, detail: "" };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

export async function testImage(cfg: ApiConfig): Promise<{ imageOk: boolean; editOk: boolean; detail: string }> {
  const r = await generateImage(cfg, "a simple red square on white background", { size: CONNECTION_TEST_IMAGE_SIZE });
  if (!r.dataB64 || r.dataB64.length < 500) {
    throw new Error("图像 API 返回数据异常");
  }
  // 自动探测该模型是否支持参考图/图生图，并把结果写回配置，避免手动改配置。
  // 合并而不是覆盖已知能力表，保留准确配置（如 Qwen 的 supportsSeed / data-url 编码）。
  const probe = await probeImageEditSupport(cfg);
  if (probe.ok) {
    const known = knownImageModelCapabilities(cfg.model);
    const base = known ?? { maxReferenceImages: 0, supportsSeed: false, supportsImageEdit: false, referenceEncoding: "raw-base64" as const };
    const capabilities: ImageModelCapabilities = {
      ...base,
      supportsImageEdit: true,
      maxReferenceImages: 3,
    };
    cfg.extra ??= {};
    cfg.extra.imageCapabilities = capabilities;
    // 能力与模型绑定：换模型后旧探测结果自动作废（resolveImageModelCapabilities 只信同模型）
    cfg.extra.imageCapabilitiesModel = cfg.model;
    log.info("api", "图像模型能力自动探测完成", {
      model: cfg.model,
      supportsImageEdit: true,
      supportsSeed: capabilities.supportsSeed,
      referenceEncoding: capabilities.referenceEncoding,
      detail: probe.detail.slice(0, 120),
    });
  } else {
    // 探测未通过（网络抖动/限流/模型拒绝参考图）时不能把已有能力写成 0：一次失败就把参考图生成静默
    // 禁掉是本末倒置。保留上次成功探测或内置能力表；真正不支持参考图的模型会在生成时由 required 参考图明确报错。
    log.warn("api", "图像能力探测未通过，保留原有能力配置", { model: cfg.model, detail: probe.detail.slice(0, 120) });
  }
  return { imageOk: true, editOk: probe.ok, detail: probe.detail };
}
