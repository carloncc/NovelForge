import type { AdapterTemplate } from "./universal";
import type { ApiConfig } from "../core/types";
import { protocolForConfig } from "./providers";

/**
 * 预置服务商适配模板（图像 / TTS）。
 * 新增厂商：复制一个模板 JSON 调整即可，无需改代码。
 */
const PRESET_TEMPLATES: AdapterTemplate[] = [
  {
    id: "openai-image",
    name: "OpenAI 兼容图像（智谱 CogView / OpenAI）",
    capability: "image",
    mode: "sync",
    endpoint: "/v1/images/generations",
    requestMap: {
      model: "$model",
      prompt: "$prompt",
      n: "$count",
      size: "$sizeOpenAI",
      response_format: { value: "b64_json" },
      // 透明底（gpt-image 系）：background/output_format 只在请求透明底时才有值
      // （$background / $outputFormat 未请求时是 undefined，JSON.stringify 整键丢弃，
      //  不会给智谱 CogView 这类不支持该参数的兼容线路塞未知字段）。
      // 官方要求 background:"transparent" 时 output_format 必须是 png/webp。
      background: "$background",
      output_format: "$outputFormat",
      image: "$refImage",
      image2: "$refImage2",
      image3: "$refImage3",
      seed: "$seed",
    },
    response: { path: "data", encoding: "base64", mime: "image/png" },
    supportsTransparentBackground: true,
    description: "标准 OpenAI 兼容：POST /v1/images/generations，响应 data[0].b64_json 或 url；支持透明底（gpt-image 系：background=transparent + output_format=png）",
  },
  {
    id: "siliconflow-image",
    name: "硅基流动 FLUX（seed/负面提示词/图生图完整支持）",
    capability: "image",
    mode: "sync",
    endpoint: "/v1/images/generations",
    requestMap: {
      model: "$model",
      prompt: "$prompt",
      negative_prompt: "$negativePrompt",
      image_size: "$sizeOpenAI",
      batch_size: "$count",
      image: "$refImage",
      image2: "$refImage2",
      image3: "$refImage3",
      seed: "$seed",
    },
    response: { path: "data", encoding: "base64", mime: "image/png" },
    description: "硅基流动：POST /v1/images/generations，支持 seed（固定种子）与 negative_prompt（负面提示词），配合参考图可实现风格锚定。base_url 填 https://api.siliconflow.cn/v1",
  },
  {
    id: "openai-tts",
    name: "OpenAI 兼容 TTS（智谱 glm-4-voice / OpenAI audio/speech）",
    capability: "tts",
    mode: "sync",
    endpoint: "/v1/audio/speech",
    rawResponse: true,
    requestMap: {
      model: "$model",
      input: "$text",
      voice: "$voice",
      response_format: "$format",
      // 语速：官方 /v1/audio/speech 支持 speed（0.25~4.0，默认 1.0），本预设的默认 base_url
      // 智谱 /paas/v4/audio/speech 同样支持 speed（0.5~2，默认 1.0）——两家都能吃下剧本的每句语速，
      // 所以这里映射它。此前未映射 → 剧本标注的 speed 在 buildRequestBody 处被静默丢弃。
      // 情绪**故意不映射**：两家都没有 emotion 字段（OpenAI 只有 gpt-4o-mini-tts 的自由文本
      // instructions，不是情绪枚举），臆造字段会让整条线路 400；改由 universal.ts 的
      // 「未消费变量」告警明确告知「当前线路不支持每句情绪，已忽略」。
      speed: "$speed",
    },
    response: { mime: "audio/mpeg" },
    voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer", "zhipu_lin", "zhipu_ling"],
    description: "OpenAI 兼容语音合成：POST /v1/audio/speech，响应为原始音频；支持 speed（语速），不支持情绪字段",
  },
  {
    id: "minimax-image",
    name: "MiniMax 图像（image-01 / image-01-live）",
    capability: "image",
    mode: "sync",
    endpoint: "/v1/image_generation",
    requestMap: {
      model: "$model",
      prompt: "$prompt",
      aspect_ratio: "$sizeRatio",
      n: "$count",
      response_format: { value: "base64" },
      subject_reference: "$subjectReferences",
    },
    response: { path: "data.image_base64", encoding: "none", mime: "image/png" },
    description: "MiniMax 专有：POST /v1/image_generation，响应 data.image_base64（请求已强制 response_format=base64）",
  },
  {
    id: "minimax-tts",
    name: "MiniMax 语音（speech-2.8-hd / turbo / 2.6）",
    capability: "tts",
    mode: "sync",
    endpoint: "/v1/t2a_v2",
    requestMap: {
      model: "$model",
      text: "$text",
      stream: { value: false },
      "voice_setting.voice_id": "$voice",
      "voice_setting.speed": "$speed",
      "voice_setting.vol": "$vol",
      "voice_setting.pitch": "$pitch",
      "voice_setting.emotion": "$emotion",
      "audio_setting.format": "$format",
      "audio_setting.sample_rate": { value: 32000 },
    },
    response: { path: "data.audio", encoding: "hex", mime: "audio/mpeg" },
    voices: [
      "male-qn-qingse",
      "male-qn-jingying",
      "male-qn-badao",
      "male-qn-daxuesheng",
      "female-shaonv",
      "female-yujie",
      "female-chengshu",
      "female-tianmei",
      "junlang_nanyou",
      "lengdan_xiongzhang",
      "tianxin_xiaoling",
      "qiaopi_mengmei",
      "bingjiao_didi",
      "badao_shaoye",
      "wumei_yujie",
      "Chinese (Mandarin)_Reliable_Executive",
      "Chinese (Mandarin)_News_Anchor",
      "Chinese (Mandarin)_Mature_Woman",
      "Chinese (Mandarin)_Humorous_Elder",
      "Chinese (Mandarin)_Gentleman",
      "Chinese (Mandarin)_Sweet_Lady",
      "Chinese (Mandarin)_Radio_Host",
      "Chinese (Mandarin)_Lyrical_Voice",
    ],
    description: "MiniMax 专有：POST /v1/t2a_v2，响应 data.audio（HEX 编码音频）；支持情感（emotion）与语速/音量/音调调节",
  },
  {
    id: "dashscope-image",
    name: "阿里百炼 万相（wanx-v1）",
    capability: "image",
    mode: "async",
    endpoint: "/api/v1/services/aigc/text2image/image-synthesis",
    headers: { "X-DashScope-Async": "enable" },
    requestMap: {
      model: "$model",
      "input.prompt": "$prompt",
      "parameters.size": "$sizeString",
      "parameters.n": "$count",
      "parameters.seed": "$seed",
      "parameters.negative_prompt": "$negativePrompt",
    },
    poll: {
      endpoint: "/api/v1/tasks/{taskId}",
      taskIdPath: "output.task_id",
      statusPath: "output.task_status",
      successWhen: "SUCCEEDED",
      failedWhen: "FAILED",
      resultPath: "output.results",
      resultItemPath: "url",
      intervalMs: 1500,
      maxPolls: 60,
    },
    response: { encoding: "none", mime: "image/png" },
    description: "阿里百炼任务式：提交 image-synthesis → 轮询 tasks/{id} → OSS URL。base_url 填 https://{workspaceId}.cn-beijing.maas.aliyuncs.com",
  },
  {
    id: "dashscope-tts",
    name: "阿里百炼 CosyVoice（cosyvoice-v2）",
    capability: "tts",
    mode: "async",
    endpoint: "/api/v1/services/audio/tts/speech-synthesis",
    headers: { "X-DashScope-Async": "enable" },
    requestMap: {
      model: "$model",
      "input.text": "$text",
      "parameters.voice": "$voice",
      "parameters.format": "$format",
      // 语速/情绪**故意不映射**（2026-10 查证结论）：本模板走的是百炼旧版异步端点
      // /api/v1/services/audio/tts/speech-synthesis（parameters.* 结构），而官方现行文档只覆盖
      // 新端点 /api/v1/services/audio/tts/SpeechSynthesizer —— 那里语速是 input.rate（[0.5,2]，
      // 默认 1.0），情感靠 input.instruction 自然语言指令，与 parameters.* 不同源、也不同层级。
      // 旧端点是否接受 parameters.rate 查无权威依据（官方文档已不再描述该端点），
      // 而 DashScope 对未知字段通常直接 400 —— 臆造字段会让整条付费线路全废。
      // 因此保持不映射，由 universal.ts 的「未消费变量」告警明确告知用户「已忽略每句语速/情绪」。
    },
    poll: {
      endpoint: "/api/v1/tasks/{taskId}",
      taskIdPath: "output.task_id",
      statusPath: "output.task_status",
      successWhen: "SUCCEEDED",
      failedWhen: "FAILED",
      resultPath: "output.results",
      resultItemPath: "audio_url",
      intervalMs: 1500,
      maxPolls: 60,
    },
    response: { encoding: "none", mime: "audio/mpeg" },
    voices: [
      "longxiaochun",
      "longxiaoxia",
      "longshu",
      "longhua",
      "longchen",
      "longjing",
      "longxiaozhang",
      "longyue",
      "longzhou",
      "longxiang",
    ],
    description: "阿里百炼任务式语音合成：提交 speech-synthesis → 轮询 → audio_url。模型示例 cosyvoice-v2 / cosyvoice-v1；如字段有差异可在自定义模板中调整。注意：该旧版端点未映射语速/情绪，剧本标注的每句 speed/ttsEmotion 在此线路上会被忽略（日志会给出提示）",
  },
  {
    id: "gemini-image",
    name: "Google Gemini（gemini-2.5-flash-image / 2.0-flash-exp）",
    capability: "image",
    mode: "sync",
    endpoint: "/v1beta/models/{model}:generateContent",
    requestMap: {
      "contents[0].parts[0].text": "$prompt",
      "generationConfig.responseModalities": { value: ["IMAGE"] },
      "generationConfig.seed": "$seed",
    },
    response: { path: "candidates", encoding: "base64", mime: "image/png" },
    description:
      "Google 图像生成：POST /v1beta/models/{model}:generateContent，响应 candidates[0].content.parts[0].inlineData.data。base_url 填 https://generativelanguage.googleapis.com",
  },
  {
    id: "stability-image",
    name: "Stability AI（stable-image-core / sd3.5 / sdxl）",
    capability: "image",
    mode: "sync",
    endpoint: "/v1/generation/{model}/text-to-image",
    contentType: "form",
    auth: { type: "header", name: "Authorization" },
    rawResponse: true,
    requestMap: {
      prompt: "$prompt",
      negative_prompt: "$negativePrompt",
      aspect_ratio: "$sizeRatio",
      seed: "$seed",
      output_format: { value: "png" },
    },
    response: { mime: "image/png" },
    description:
      "Stability AI 专有：multipart/form-data POST，响应为原始 PNG 二进制。key 填 sk-...（Authorization: sk-...，不带 Bearer）",
  },
];

export function getTemplate(id: string | undefined): AdapterTemplate | undefined {
  return PRESET_TEMPLATES.find((t) => t.id === id);
}

/** 自定义适配器模板校验结果（#1126：配置页与落盘前统一走这一个校验，避免「alert 后坏值照样保存」） */
type CustomTemplateCheck =
  | { ok: true; template: AdapterTemplate }
  | { ok: false; error: string };

/**
 * 解析并校验自定义适配器模板 JSON：
 * - 语法错误 → 给出可读的解析错误（配置页内联展示，不再 alert 后照样写值）
 * - 语法正确但缺少 endpoint/requestMap → 同样视为无效（运行期根本用不了）
 * - #1317：顶层键白名单——未知键直接拒绝，避免拼写错误/注入字段静默进入请求管线
 */
const TEMPLATE_TOP_KEYS = new Set([
  "id", "name", "capability", "mode", "endpoint", "method", "headers",
  "contentType", "auth", "requestMap", "response", "poll", "voices",
  "rawResponse", "supportsTransparentBackground", "description",
]);
export function checkCustomTemplate(raw: string | undefined): CustomTemplateCheck {
  const text = (raw ?? "").trim();
  if (!text) return { ok: false, error: "模板为空" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "模板必须是 JSON 对象" };
  }
  const unknownKeys = Object.keys(parsed as Record<string, unknown>).filter((k) => !TEMPLATE_TOP_KEYS.has(k));
  if (unknownKeys.length) {
    return { ok: false, error: `模板含未知顶层字段（拼写错误？）：${unknownKeys.slice(0, 5).join("、")}` };
  }
  const template = parsed as AdapterTemplate;
  if (!template.endpoint || !template.requestMap) {
    return { ok: false, error: "模板缺少必填字段 endpoint / requestMap" };
  }
  return { ok: true, template };
}

/** 解析配置对应的适配器模板：优先自定义模板，其次预置模板 */
export function resolveTemplate(cfg: { adapter?: string; extra?: Record<string, unknown> }): AdapterTemplate | undefined {
  const custom = cfg.extra?.customTemplate;
  if (typeof custom === "string" && custom.trim()) {
    const checked = checkCustomTemplate(custom);
    if (checked.ok) return checked.template;
  }
  const tpl = getTemplate(cfg.adapter);
  if (tpl) return tpl;
  // 旧配置未选适配器时：按协议自动映射（硅基流动自动启用 seed/负面提示词增强模板）
  const protocol = cfg.extra?.protocol;
  if (protocol === "siliconflow-image") return getTemplate("siliconflow-image");
  // 硅基流动语音走 OpenAI 兼容 TTS（未提供独立预置模板，明确回退而非静默 undefined）
  if (protocol === "siliconflow-speech") return getTemplate("openai-tts");
  return undefined;
}

export function templatesForCapability(capability: "image" | "tts"): AdapterTemplate[] {
  return PRESET_TEMPLATES.filter((t) => t.capability === capability);
}

/**
 * 图像线路**真正生效**的模板（唯一真源）：优先自定义/预置模板，其次按协议兜底。
 *
 * 为什么必须收口成一个函数：旧配置的通道 `adapter` 是空串（存量用户大量如此），
 * 此时 resolveTemplate 返回 undefined，而 generateImage 会按协议兜底到 openai-image。
 * 若「透明底能力判定」自己另写一份口径（只看 resolveTemplate），就会出现
 * 「判定说不支持 → 不请求透明底」而实际请求本来会走支持透明底的模板——
 * 用户打开开关却毫无效果，且没有任何日志线索。generateImage 与能力判定必须调同一个函数。
 */
export function resolveImageTemplate(cfg: ApiConfig): AdapterTemplate {
  return resolveTemplate(cfg)
    ?? getTemplate(protocolForConfig(cfg, "image") === "siliconflow-image" ? "siliconflow-image" : "openai-image")!;
}
