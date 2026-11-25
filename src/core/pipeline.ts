import type {
  ApiConfig,
  AssetMap,
  CharacterCard,
  ChapterInfo,
  ChapterScript,
  CostStats,
  ExtractionResult,
  FailedTask,
  GenerationOptions,
  MaterialAsset,
  NovelDoc,
  PipelineEvent,
  PipelineResult,
  ProjectMeta,
  ProjectVisualBible,
  StageFeedback,
  StageKey,
} from "./types";
import { t } from "../i18n";
import { STAGE_ORDER, languageName, DEFAULT_BACKGROUND_REUSE } from "./types";
import type { RenderAssets, WebgalLanguage } from "./render";
import { SUPPORTED_WEBGAL_VERSION } from "./render";
import { sanitizeId, inferWebgalLanguage } from "./render";
import { demoExtract } from "./extract";
import { extractFromNovelAgent, extractFromNovelChunked, mergeCharacter, normalizeName } from "./extractAgent";
import { scriptChapter, demoScriptAll, verifyScriptAgainstSource, scriptVerifyFileName, readScriptVerify, writeScriptVerify, SCRIPT_MIN_KEPT_RATIO, SCRIPT_MIN_NARRATION_RATIO } from "./script";
import type { ScriptVerifyResult } from "./script";
import { translateChapter } from "./translate";
import { aiSplitChapters, chapterCharBudget, splitChaptersForFallback } from "./split";
import type { AiSplitOptions, SplitStats } from "./split";
import { generateImages } from "./images";
import { generateVoice, vocalKeysForChapters } from "./voice";
import { assembleProject, gameKeyFor } from "./project";
import {
  cacheDirFor,
  titleHash,
  scriptCacheRest,
  scriptCacheFileName,
  scriptFingerprint,
  cardsFingerprint,
  isScriptPartFileName,
  writeChapterKeys,
  isSkeletonNovel,
  SKELETON_NOVEL_MESSAGE,
  type ChapterKeysFile,
} from "./cache";
import { attachCharacterImageUsage, imageUsageReport } from "./imageUsage";
import { resolveProjectTitle } from "./title";
export { titleHash, scriptCacheRest, scriptCacheFileName };
import { normalizeNovelText } from "./chapters";
import { tauri } from "../utils/tauri";
import { errMsg } from "../utils/errors";
import { classifyError } from "../utils/errorClassifier";
import { log as logger } from "../utils/logger";
import { configIsUsable } from "../api/providers";
import { setActiveAbortSignal, registerRunAbort, unregisterRunAbort } from "../api/abort";
import { concurrencyFor } from "../stores/configMigration";
import { voiceLibraryFor } from "../stores/config";
import { setLlmConcurrency } from "../api/openaiCompatible";
import { assertVisualBibleApprovalStatus, assertVisualBibleReadyForImages, ensureCostumeAnchors, loadVisualBible } from "./visualBible";
import { readAssetMap, updateAssetMap, backupAssetMap } from "./assetMap";
import { parseChapterScript } from "./dataValidation";
import { failedTaskIdentity, mutateFailedTasks } from "./failedTasks";
import { stripImageExt } from "../core/cache";

interface PipelineInput {
  novel: NovelDoc;
  cards?: ExtractionResult;
  llm?: ApiConfig;
  vision?: ApiConfig;
  image?: ApiConfig;
  tts?: ApiConfig;
  visualBible?: ProjectVisualBible;
  materials: MaterialAsset[];
  outputDir: string;
  templateDir: string;
  options: GenerationOptions;
  log: (ev: PipelineEvent) => void;
  /** 本次要执行的阶段（默认全部）。未勾选的阶段从磁盘缓存/产物读取，供分阶段生成 */
  stages?: StageKey[];
  /** 各阶段重生成意见，重跑该阶段时注入给 LLM */
  feedback?: StageFeedback;
  /** 强制重跑且跳过缓存的阶段（如「重新剧本/重新图像/重新配音」），即使没有意见也生效 */
  forceStages?: StageKey[];
  /**
   * 单章节模式保护：为 true 时，若有已启用章节因无剧本缓存被跳过，
   * 在组装前直接抛错（避免组装删掉已有章节的游戏文件导致游戏缩水）。
   * 由单章节重跑/队列调用，普通全量流程不传。
   */
  requireFullScriptCoverage?: boolean;
  /**
   * 纯追加式增量加更：baseFullText 为已生成部分的原文全文，tailText 为新增章节原文。
   * 要求 split.json 缓存指纹与 baseFullText 一致；旧章节/卡片/素材全部保留，
   * 只对新增部分分章→增量提取→生成新章。需要 stages 包含 split+extract+script。
   */
  append?: { baseFullText: string; tailText: string };
}

/**
 * #1494：失败项落盘合并窗口。
 * 批量失败时旧实现"每次失败都整份读改写 failed.json"→ O(n²) 磁盘 I/O；
 * 现在首次失败立刻落盘（保留崩溃恢复时效），窗口内的后续失败合并进一次写。
 */
const NF_PIPELINE_FAILED_TASKS_FLUSH_MS = 500;

/**
 * 各阶段预估单价（元）。**单一事实来源**：页面侧的展示用价（如 imageStory 的 IMAGE_YUAN_EACH）
 * 一律从这里取，不要再各自写字面量——否则改一处会导致两个页面报出不同的费用
 * （本会话 #1558 就是「同名/同口径的两份实现悄悄漂移」的同类教训）。
 */
export const DEFAULT_PRICES = {
  llmInYuanPer1m: 2,
  llmOutYuanPer1m: 8,
  imageYuanEach: 0.3,
  ttsYuanPer1mChars: 500,
};

/**
 * LLM 文本错误是否值得自动重试：网络/限流/5xx/服务端临时/JSON 解析类可重试；
 * 参数/鉴权/模型不存在等配置类错误不重试（避免浪费调用）。
 */
/**
 * LLM 文本调用失败自动重试：错误分类驱动（网络/限流/未知退避重试；鉴权/参数/中止/内容审查直接失败）+ 递增间隔（1s→10s→…→60s）。
 */
async function withTextRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; isAborted?: () => boolean; onRetry?: (attempt: number, delayMs: number, err: unknown) => void },
): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    if (opts.isAborted?.()) throw new Error("已中止");
    try {
      return await fn();
    } catch (e) {
      const cls = classifyError(e);
      // 硬失败（鉴权/参数/中止）与内容审查 → 不重试直接抛出
      if (cls === "auth" || cls === "invalid_param" || cls === "aborted" || cls === "content_moderation") throw e;
      if (attempt >= retries) throw e;
      // 网络/限流/未知 → 递增退避（首次 1s、二次 10s、之后每次 +10s，封顶 60s）
      const delay = attempt === 0 ? 1000 : Math.min(60_000, attempt * 10_000);
      opts.onRetry?.(attempt + 1, delay, e);
      // 1301：退避此前不可中止（raw setTimeout 睡满）。改分片可中断等待。
      let remaining = delay;
      while (remaining > 0) {
        if (opts.isAborted?.()) throw new Error("已中止");
        const step = Math.min(250, remaining);
        await new Promise((r) => setTimeout(r, step));
        remaining -= step;
      }
      if (opts.isAborted?.()) throw new Error("已中止");
    }
  }
}

/** 追加拼接原文：与导入链共用 normalizeNovelText 归一化（B12）。
 * 旧实现只 trim 尾部、不折叠多空行，导致「追加后的 fullText」与「重启后按源文件重新导入的 fullText」
 * 多空行不一致 → 指纹失配被误判成小说内容变化、静默重分章并作废下游缓存。 */
export function joinAppendText(baseFullText: string, tailText: string): string {
  return `${normalizeNovelText(baseFullText)}\n\n${normalizeNovelText(tailText)}`;
}

/** 小说全文指纹：源路径 + 正文内容哈希，用于分章/卡片缓存作废判断 */
export function novelFingerprint(fullText: string): string {
  let h = 5381;
  for (const ch of fullText) {
    h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0;
  }
  return `${fullText.length}:${h.toString(36)}`;
}

/** 小说正文指纹（分隔符不敏感）：拼接各章正文后整体哈希。
 * AI 重分章只改切分点、不改文字时指纹不变——旧实现用带分隔符 join，
 * 切分点一动就误判"小说内容变化"并删掉整个图片/配音缓存。 */
export function novelBodyFingerprint(texts: (string | undefined | null)[]): string {
  let h = 5381;
  for (const t of texts) {
    const s = t || "";
    for (const ch of s) {
      h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0;
    }
  }
  return h.toString(36);
}

/** 标题归一化（legacy 剧本缓存对齐用）：忽略空白/大小写差异 */
function normalizeTitle(title: string): string {
  return (title || "").trim().replace(/\s+/g, "").toLowerCase();
}

/**
 * 把小说指纹写进**内存**卡片对象（导出以便单测直接钉住）。
 *
 * 为什么必须落到对象上而不是序列化时现拼：卡片对象会被多条路径整份写盘
 * （提取写盘、剧本使用情况写回 cards.json、组装阶段覆写 cards.json），
 * 任何一条忘记带上 _novelFp，下一次运行就会把整本重新提取（付费）+ 重画立绘。
 * 字段放在对象上，写盘路径无论怎么写都保留它。
 */
export function setCardsNovelFp<T extends object>(cards: T | undefined | null, novelFp: string | undefined): T | undefined {
  if (!cards || !novelFp) return cards ?? undefined;
  (cards as T & { _novelFp?: string })._novelFp = novelFp;
  return cards;
}

/** 分章入口：有 LLM 用 AI 分章，无 LLM 用规则回退（调用方据此记录分章来源） */
export type SplitMethod = "ai" | "fallback";
async function splitNovelForPipeline(
  cfg: ApiConfig | undefined,
  fullText: string,
  onUsage?: (pt: number, ct: number) => void,
  feedback?: string,
  concurrency = 3,
  out?: { method?: SplitMethod; stats?: SplitStats },
  splitOpts?: AiSplitOptions,
): Promise<ChapterInfo[]> {
  if (!cfg?.apiKey) {
    if (out) out.method = "fallback";
    return splitChaptersForFallback(fullText);
  }
  if (out) out.method = "ai";
  const stats: SplitStats = {};
  // 单章预算自适应（#800）：按模型上下文与剧本输出上限算，避免超长章忠实改编时丢旁白
  const chapters = await aiSplitChapters(cfg, fullText, onUsage, chapterCharBudget(cfg, fullText), feedback, concurrency, stats, splitOpts);
  if (out) out.stats = stats;
  return chapters;
}

/** 图片固定种子：用户指定则用之；否则按标题稳定派生，保证同一项目多次生成风格一致 */
function imageSeedFor(title: string, opts: GenerationOptions): number | undefined {
  if (opts.imageSeed && opts.imageSeed > 0) return Math.floor(opts.imageSeed);
  let h = 5381;
  for (const ch of title) {
    h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0;
  }
  return h % 2147483647;
}

// 章节内场景 id 去重：LLM 可能输出重复 id，会导致背景图/配音/BGM 互相覆盖。
// 幂等：重复 id 追加 _2/_3 后缀；已带后缀的不重复处理。
//
// 去重必须按 **sanitizeId 之后的形态**判重，而不是原始 id：配音/背景/CG/立绘的
// 缓存键全都是 sanitizeId(scene.id)，而 sanitizeId 把非 [a-zA-Z0-9_-] 全替换成 "_"，
// 于是「城门」与「城楼」两个不同场景都会变成 "___"。原始 id 互不相同便不会被这里
// 去重，但下游键完全相同 → 两人共用一份配音/背景图。
// 故 seen 集合登记 sanitize 后的形态，冲突时给原始 id 加后缀直到 sanitize 后也唯一。
export function ensureUniqueSceneIds(script: ChapterScript): void {
  const seen = new Set<string>();
  const planned: (string | null)[] = [];
  for (const scene of script.scenes) {
    const base = scene.id || "s";
    let id = base;
    let n = 2;
    // 后缀加在原始 id 上：sanitizeId 保留 a-zA-Z0-9_-，所以 "_2" 会让 sanitize 结果同步变化。
    while (seen.has(sanitizeId(id))) id = `${base}_${n++}`;
    seen.add(sanitizeId(id));
    planned.push(id === base ? null : id);
  }
  script.scenes.forEach((scene, i) => {
    if (planned[i]) scene.id = planned[i]!;
  });
}

/** 跨章场景 id 唯一化：LLM 不同章都可能输出 s1/s2…，同名会导致背景图/配音/BGM 互相覆盖
 * （实测 92 个背景任务挤进 6 个文件）。在整批章节收集完成后调用一次，确保全局唯一。
 * 幂等：首次出现的 id（含已带 _数字 后缀）原样保留；冲突时剥掉旧数字后缀后递增，保证 s1_2 冲突得 s1_3 而非 s1_2_2。 */
export function dedupeSceneIdsAcrossChapters(chapters: ChapterScript[]): void {
  const used = new Set<string>();
  for (const chapter of chapters) {
    for (const scene of chapter.scenes) {
      const raw = scene.id || "s";
      if (!used.has(raw)) {
        used.add(raw);
        scene.id = raw;
        continue;
      }
      const stem = raw.replace(/_\d+$/, "") || "s";
      let n = 2;
      while (used.has(`${stem}_${n}`)) n++;
      used.add(`${stem}_${n}`);
      scene.id = `${stem}_${n}`;
    }
  }
}

/** 映射剪枝（纯函数，就地删除）：删掉当前剧本不再引用的 bg/cg/vocal 旧条目；
 * 旧版 CG 键 cg_<章>_<scene> 若场景仍存在则迁移为新键 <scene>，否则删除。
 * 人物/物品键无法仅凭剧本判定归属，留给 repairImageAssets（需卡片上下文）处理。 */
export function pruneAssetRefs(
  assets: { bg: Record<string, string>; cg: Record<string, string>; vocal: Record<string, string> },
  chapters: ChapterScript[],
): { bg: number; cg: number; cgMigrated: number; vocal: number } {
  const stat = { bg: 0, cg: 0, cgMigrated: 0, vocal: 0 };
  const bgKeep = new Set<string>();
  const cgKeep = new Set<string>();
  for (const ch of chapters) {
    for (const s of ch.scenes) {
      bgKeep.add(s.id);
      if (s.cgEvent) cgKeep.add(s.id);
    }
  }
  for (const k of Object.keys(assets.bg)) {
    if (!bgKeep.has(k)) { delete assets.bg[k]; stat.bg++; }
  }
  for (const [k, v] of Object.entries(assets.cg)) {
    // 新键本身就在保留集里：先认，避免数字开头的 scene.id（如 1_a）被当成旧版 cg_1_a 误伤
    if (cgKeep.has(k)) continue;
    const legacy = /^(\d+)_(.+)$/.exec(k);
    if (legacy) {
      const sceneId = legacy[2];
      if (cgKeep.has(sceneId)) {
        if (assets.cg[sceneId] === undefined) {
          assets.cg[sceneId] = v;
          stat.cgMigrated++;
        }
      } else {
        stat.cg++;
      }
      delete assets.cg[k];
      continue;
    }
    if (!cgKeep.has(k)) { delete assets.cg[k]; stat.cg++; }
  }
  const vocalKeep = new Set(vocalKeysForChapters(chapters));
  for (const k of Object.keys(assets.vocal)) {
    if (!vocalKeep.has(k)) { delete assets.vocal[k]; stat.vocal++; }
  }
  return stat;
}

/** 剪枝保留集：启用章剧本 + 停用章缓存剧本（只贡献 scene/cg/vocal 键，不参与组装）。
 * 停用章不进 chapters（防组装写回），但其映射必须保留——否则重启用后只跑组装，背景/配音缺失。
 *
 * keys：本轮的章节键映射（novel index → 位置 + 去重后 scene.id）。停用章剧本来自**磁盘缓存**，
 * 里面存的是 novel index 与**去重前**的 scene.id；而 assets 映射的键是「重编号 + 跨章去重后」的。
 * 两个口径不一致时保留集就保护不住真实键：同地点跨章共享场景卡（网文常态）下，
 * 第 5 章缓存里的 s3 在产出侧是 s3_2，保留集里只有 s3 → 剪枝把 assets.bg.s3_2 当过期删掉
 * → 重启用第 5 章后只跑组装即缺背景、台词无声。传入映射后按产出键对齐（无映射的章原样保留）。 */
export function buildPruneKeepChapters(
  chapters: ChapterScript[],
  disabledScripts: ChapterScript[],
  keys?: Pick<ChapterKeysFile, "posByIndex" | "sceneIdsByIndex"> | null,
): ChapterScript[] {
  if (!disabledScripts.length) return chapters;
  // 不能按 c.chapter 去重：进到这里时启用章已被原地重编号为 0..k-1（pipeline 的
  // chapters.forEach((c, i) => c.chapter = i)），而停用章剧本仍带**原始** novel index
  // （缓存写在重编号之前，loadDisabledScriptsForPrune 也按原始 index 选）。
  // 旧实现用重编号后的集合去过滤，任何「原始 index ≤ k」的停用章都会被当成重复项丢掉，
  // 只有排在末尾的停用章侥幸留下 → 剪枝会删掉中间停用章的 bg/cg/vocal 映射，
  // 重新启用后只跑组装就背景缺失、台词没声。保留集重复项本身无害（Set 并集），直接合并。
  const mapped = keys ? disabledScripts.map((s) => alignDisabledScriptToKeys(s, keys)) : disabledScripts;
  return [...chapters, ...mapped];
}

/** 把停用章的磁盘剧本对齐到真实产出键（纯函数，返回新对象）：
 * ① chapter 换成「启用章序号」——配音键 sceneVocalKey(chapter, scene.id, i) 里的章节号用的是**位置**，
 *    而磁盘剧本里存的是 novel index（缓存写在重编号之前）；停用章不进组装，改写它不影响产物。
 * ② scene.id 按顺序换成去重后的 id（数量不符时不动，宁可退化成旧行为也不错位覆盖）。 */
export function alignDisabledScriptToKeys(
  script: ChapterScript,
  keys: Pick<ChapterKeysFile, "posByIndex" | "sceneIdsByIndex">,
): ChapterScript {
  const novelIndex = script.chapter;
  const pos = keys.posByIndex?.[String(novelIndex)];
  const ids = keys.sceneIdsByIndex?.[String(novelIndex)];
  const next = { ...script };
  if (Number.isInteger(pos)) next.chapter = pos;
  if (Array.isArray(ids) && ids.length === script.scenes.length) {
    next.scenes = script.scenes.map((scene, i) => (scene.id === ids[i] ? scene : { ...scene, id: ids[i] }));
  }
  return next;
}

/** 重提 id 对齐（纯函数）：新卡片按归一化姓名认领老 id，避免视觉守门/人物图/配音因 id  churn 全废。
 * 同名只认领一次（多 Claim  protection：第二个同名新人保留自己的 id，不硬并）；
 * 场景按 location、物品按 name 同样认领老 id（背景/物品图按 id 存，id 漂移会导致重复出图与死映射）。
 * 身份类粘性字段（音色映射/参考图/已选音色）沿用老的，描述类取新的。
 * 老卡片没有时原样返回。 */
export function alignExtractedIds(
  oldCards: ExtractionResult | undefined,
  fresh: ExtractionResult,
): { aligned: ExtractionResult; adopted: number; adoptedScenes: number; adoptedItems: number } {
  if (!oldCards) return { aligned: fresh, adopted: 0, adoptedScenes: 0, adoptedItems: 0 };
  const oldByName = new Map<string, CharacterCard>();
  for (const c of oldCards.characters ?? []) {
    const k = normalizeName(c.name);
    if (k && !oldByName.has(k)) oldByName.set(k, c);
  }
  const claimedOldIds = new Set<string>();
  const usedCharIds = new Set<string>();
  // 保留「自有 id」前也必须查重：同一批提取里出现两张同名卡时（追加提取会重复登记同一角色，
  // mergeAppendedCards 的注释已把这种输入当作预期），两张卡都走「保留自己 id」分支并保留
  // 同一个 id，于是下游 figure_<id>/threeview/item/vocal 键全部互相覆盖——一个角色的立绘
  // 与配音被另一个顶掉。与 mergeAppendedCards 的 uniqueId 同口径加 _x 后缀。
  const claimId = (want: string, used: Set<string>): string => {
    let id = want;
    let n = 2;
    while (used.has(id)) id = `${want}_x${n++}`;
    used.add(id);
    return id;
  };
  let adopted = 0;
  const characters = fresh.characters.map((fc) => {
    const key = normalizeName(fc.name);
    const hit = key ? oldByName.get(key) : undefined;
    // usedCharIds 兜底：老 id 已被本批其它新卡占用时不认领，避免对齐后出现重复 id
    if (!hit || hit.id === fc.id || claimedOldIds.has(hit.id) || usedCharIds.has(hit.id)) {
      const id = claimId(fc.id, usedCharIds);
      return id === fc.id ? fc : { ...fc, id };
    }
    claimedOldIds.add(hit.id);
    usedCharIds.add(hit.id);
    adopted++;
    return {
      ...fc,
      id: hit.id,
      // B56：老卡上的音色选择（含用户手工选过的 voiceName）优先，仅老卡缺失时才用新值，
      // 否则每次重提都会把人工选好的音色冲回 AI 随机分配
      voiceProfileId: hit.voiceProfileId ?? fc.voiceProfileId,
      voiceName: hit.voiceName || fc.voiceName,
      referenceImage: fc.referenceImage ?? hit.referenceImage,
      referenceImagePath: fc.referenceImagePath ?? hit.referenceImagePath,
      // 角色图片档位（次要角色/路人=省图）是**用户手工选择**，与音色同理属于身份粘性字段：
      // 老卡有值就沿用，否则每次重提都把用户降下来的档位冲回 auto（路人又按主要角色的量出图）
      figureTier: hit.figureTier ?? fc.figureTier,
    };
  });
  const oldSceneByLoc = new Map<string, (typeof fresh.scenes)[number]>();
  for (const os of oldCards.scenes ?? []) {
    const k = normalizeName(os.location);
    if (k && !oldSceneByLoc.has(k)) oldSceneByLoc.set(k, os);
  }
  const claimedSceneIds = new Set<string>();
  const usedSceneIds = new Set<string>();
  let adoptedScenes = 0;
  const scenes = fresh.scenes.map((fs) => {
    const key = normalizeName(fs.location);
    const hit = key ? oldSceneByLoc.get(key) : undefined;
    if (!hit || hit.id === fs.id || claimedSceneIds.has(hit.id) || usedSceneIds.has(hit.id)) {
      const id = claimId(fs.id, usedSceneIds);
      return id === fs.id ? fs : { ...fs, id };
    }
    claimedSceneIds.add(hit.id);
    usedSceneIds.add(hit.id);
    adoptedScenes++;
    return { ...fs, id: hit.id, imagePrompt: fs.imagePrompt || hit.imagePrompt };
  });
  const oldItemByName = new Map<string, (typeof fresh.items)[number]>();
  for (const oi of oldCards.items ?? []) {
    const k = normalizeName(oi.name);
    if (k && !oldItemByName.has(k)) oldItemByName.set(k, oi);
  }
  const claimedItemIds = new Set<string>();
  const usedItemIds = new Set<string>();
  let adoptedItems = 0;
  const items = fresh.items.map((fi) => {
    const key = normalizeName(fi.name);
    const hit = key ? oldItemByName.get(key) : undefined;
    if (!hit || hit.id === fi.id || claimedItemIds.has(hit.id) || usedItemIds.has(hit.id)) {
      const id = claimId(fi.id, usedItemIds);
      return id === fi.id ? fi : { ...fi, id };
    }
    claimedItemIds.add(hit.id);
    usedItemIds.add(hit.id);
    adoptedItems++;
    return { ...fi, id: hit.id, imagePrompt: fi.imagePrompt || hit.imagePrompt };
  });
  return { aligned: { ...fresh, characters, scenes, items }, adopted, adoptedScenes, adoptedItems };
}

/** 提取退化熔断：老卡片 ≥3 人且新卡片不足半数 → 视为提取失败，不覆盖（纯函数供单测） */
export function isExtractDegraded(oldCount: number, newCount: number): boolean {
  return oldCount >= 3 && newCount * 2 < oldCount;
}

/** 增量卡片合并（纯追加）：老卡片为底，新增部分提取结果按归一化姓名并入。
 * 同名角色视为同一人（老 id/字段保留、缺字段补齐、动作并集）；
 * 场景按 location、物品按 name 同名合并（缺字段补齐、保留既有 id），避免同批追加里
 * 同一地点/道具被登记成多张卡（重复出图/死条目）；
 * 新角色/场景/物品 id 若与老 id 冲突则加后缀避让。返回合并结果与新增统计。 */
export function mergeAppendedCards(
  oldCards: ExtractionResult,
  freshCards: ExtractionResult,
): { merged: ExtractionResult; addedCharacters: string[]; addedScenes: number; addedItems: number } {
  const merged: ExtractionResult = {
    ...oldCards,
    characters: oldCards.characters.map((c) => ({ ...c })),
    scenes: oldCards.scenes.map((s) => ({ ...s })),
    items: oldCards.items.map((i) => ({ ...i })),
  };
  const addedCharacters: string[] = [];
  const usedIds = new Set<string>([
    ...merged.characters.map((c) => c.id),
    ...merged.scenes.map((s) => s.id),
    ...merged.items.map((i) => i.id),
  ]);
  const uniqueId = (want: string): string => {
    let id = want || "x";
    let n = 2;
    while (usedIds.has(id)) id = `${want || "x"}_x${n++}`;
    usedIds.add(id);
    return id;
  };
  const charByName = new Map<string, (typeof merged.characters)[number]>();
  const sceneByName = new Map<string, (typeof merged.scenes)[number]>();
  const itemByName = new Map<string, (typeof merged.items)[number]>();
  for (const c of merged.characters) {
    const key = normalizeName(c.name);
    if (key && !charByName.has(key)) charByName.set(key, c);
  }
  for (const s of merged.scenes) {
    const key = normalizeName(s.location);
    if (key && !sceneByName.has(key)) sceneByName.set(key, s);
  }
  for (const i of merged.items) {
    const key = normalizeName(i.name);
    if (key && !itemByName.has(key)) itemByName.set(key, i);
  }
  for (const fc of freshCards.characters) {
    const key = normalizeName(fc.name);
    const hit = key ? charByName.get(key) : undefined;
    if (hit) {
      mergeCharacter(hit, { ...fc, id: hit.id });
    } else {
      const card = { ...fc, id: uniqueId(fc.id) };
      merged.characters.push(card);
      // 回填索引：同一批追加里出现两次的同名角色，第二次会并入这张新卡而不是再建一张
      if (key) charByName.set(key, card);
      addedCharacters.push(fc.name || fc.id);
    }
  }
  let addedScenes = 0;
  for (const fs of freshCards.scenes) {
    const key = normalizeName(fs.location);
    const hit = key ? sceneByName.get(key) : undefined;
    if (hit) {
      for (const k of ["location", "atmosphere", "time", "imagePrompt"] as const) {
        if (!hit[k] && fs[k]) hit[k] = fs[k];
      }
    } else {
      const card = { ...fs, id: uniqueId(fs.id) };
      merged.scenes.push(card);
      if (key) sceneByName.set(key, card);
      addedScenes++;
    }
  }
  let addedItems = 0;
  for (const fi of freshCards.items) {
    const key = normalizeName(fi.name);
    const hit = key ? itemByName.get(key) : undefined;
    if (hit) {
      for (const k of ["name", "appearance", "note", "imagePrompt"] as const) {
        if (!hit[k] && fi[k]) hit[k] = fi[k];
      }
    } else {
      const card = { ...fi, id: uniqueId(fi.id) };
      merged.items.push(card);
      if (key) itemByName.set(key, card);
      addedItems++;
    }
  }
  // 世界观卡（lore）此前整批没并：非追加路径是整份写入 {...cards}，追加路径只并了
  // 角色/场景/物品，于是「增量追加」把新章节提取到的世界观卡静默丢掉——世界观列表不增长，
  // cards.ts 的 loreContextForScript 也不会给新章节任何设定上下文，只能整本重提（付费）。
  // 按 id / 归一化标题去重，老卡优先。
  const lore = [...(merged.lore ?? [])];
  const loreIds = new Set(lore.map((l) => l.id));
  const loreTitles = new Set(lore.map((l) => normalizeName(l.title)).filter(Boolean));
  for (const fl of freshCards.lore ?? []) {
    const titleKey = normalizeName(fl.title);
    if (loreIds.has(fl.id) || (titleKey && loreTitles.has(titleKey))) continue;
    lore.push(fl);
    loreIds.add(fl.id);
    if (titleKey) loreTitles.add(titleKey);
  }
  merged.lore = lore;
  return { merged, addedCharacters, addedScenes, addedItems };
}

export class Pipeline {
  private cost: CostStats = {
    llmTokens: 0,
    imageCount: 0,
    ttsChars: 0,
    llmCostYuan: 0,
    imageCostYuan: 0,
    ttsCostYuan: 0,
  };
  private cacheRoot = "";
  /** 本次运行的小说指纹（源路径 + 正文哈希）：提取阶段算出后挂在这里，
   *  供剧本使用情况写回卡片时原样保留 _novelFp（丢了会被当成过期缓存重新提取，付费）。 */
  private novelFp = "";
  /** 本次运行的章节键映射（novel index → 位置 + 去重后 scene.id + 配音键），剧本阶段收集完后统计。
   *  同一份映射被三处复用：落盘 chapter-keys.json、剪枝保留集（与产出键同口径）、停用章对齐。 */
  private chapterKeys: ChapterKeysFile | null = null;
  private aborted = false;
  /** #784：在途请求的中止桥——stop 时 abort，让 API 层（Tauri/Web 两条传输）中断已发出的请求 */
  private abortController = new AbortController();
  private failedTasks: FailedTask[] = [];
  /** 本次运行中成功产出的任务 id：跨运行收敛 failed.json（成功过的不再留在失败列表） */
  private succeededTaskIds = new Set<string>();
  private onUsageCb?: (pt: number, ct: number) => void;
  /** 图像阶段是否有任务失败（中断/429/400）。失败时跳过组装，避免产出缺图残次品。 */
  private imageHadFailures = false;
  /** 最终剧本数组位置 → novel 原始 index 的映射（剧本收集后、重编号前记录；供图像/配音分章节过滤） */
  private activeChapterIndexes: number[] = [];
  /** 本次运行的分章来源与丢弃数（供结果透出与 UI 展示） */
  private lastSplitMethod: SplitMethod | "legacy" | "import" | undefined;
  private lastSplitDiscarded = 0;
  /** 本次运行中因无缓存被跳过的章节标题（单章节模式组装前保护用） */
  private skippedScriptChapters: string[] = [];
  /** 纯追加模式新增章节的 novel index（分章后赋值；供剧本/图像/配音自动限定只跑新章） */
  private appendedIndexes: number[] = [];
  /** 纯追加模式新增章节的原始章节（分章时记录；B07 提取前按目标语言取译文用，保证新旧卡同源） */
  private appendedRawChapters: ChapterInfo[] = [];
  /** #1494：失败项落盘合并窗口——批量失败时把 N 次「读全文 + 写全文」压成常数次。
   *  旧实现每次失败都整份读改写 failed.json，一批几千个失败即 O(n²) 磁盘 I/O。
   *  语义保持"首次失败立即落盘"（崩溃/重启仍能恢复），窗口内的后续失败合并进同一次写。 */
  private failedTasksFlushTimer?: ReturnType<typeof setTimeout>;
  private failedTasksFlushChain: Promise<void> = Promise.resolve();

  constructor(private input: PipelineInput) {}

  abort(): void {
    this.aborted = true;
    // #784：同时中断在途 HTTP 请求（不再等它跑完并继续计费）
    this.abortController.abort();
  }

  private recordFailure(f: FailedTask): void {
    this.failedTasks.push(f);
    this.input.log({
      step: f.step,
      message: `失败（可在「失败项」查看重试）：${f.message}`,
      level: "error",
      at: f.at,
      taskId: f.id,
      taskKind: f.kind,
    });
    // 增量落盘：中断/崩溃/重启后「失败项」仍可恢复（#1494：批量失败时按窗口合并写） */
    this.scheduleFailedTasksPersist();
  }

  /** 当前失败的只读快照（供中止/异常路径回填 UI，避免失败列表丢失） */
  getFailedTasks(): FailedTask[] {
    return this.failedTasks.slice();
  }

  private wasSucceeded(f: FailedTask): boolean {
    if (f.kind === "image") return this.succeededTaskIds.has(failedTaskIdentity(f));
    return this.succeededTaskIds.has(f.id);
  }

  /** 合并而非覆盖：保留历史失败项（未在本次成功的），避免"任何一次无关的成功运行"把失败列表清空；
   *  本次成功的任务从列表移除（失败项只在真正修复成功后才消失）。串行化在 mutateFailedTasks 内保证。 */
  private writeFailedTasksNow(): Promise<void> {
    this.failedTasksFlushChain = this.failedTasksFlushChain.then(async () => {
      try {
        await mutateFailedTasks(this.input.outputDir, (prev) => [
          ...prev.filter((f) => !this.wasSucceeded(f) && !this.failedTasks.some((n) => failedTaskIdentity(n) === failedTaskIdentity(f))),
          ...this.failedTasks,
        ]);
      } catch {
        /* 失败列表落盘失败不阻断 */
      }
    });
    return this.failedTasksFlushChain;
  }

  /** 立即落盘（首次失败 / 收尾调用）：保证崩溃、强制退出后失败项仍在 */
  private async persistFailedTasks(): Promise<void> {
    this.clearFailedTasksFlushTimer();
    await this.writeFailedTasksNow();
  }

  /** 合并窗口内的落盘：批量失败时把每次失败一次写盘压成每窗口一次 */
  private scheduleFailedTasksPersist(): void {
    // 首个失败立即写盘（保留原有的崩溃恢复时效），并开启合并窗口吸收紧接着的批量失败
    if (this.failedTasksFlushTimer === undefined) {
      void this.writeFailedTasksNow();
      this.failedTasksFlushTimer = setTimeout(() => {
        this.failedTasksFlushTimer = undefined;
        void this.writeFailedTasksNow();
      }, NF_PIPELINE_FAILED_TASKS_FLUSH_MS);
      return;
    }
    // 窗口内：不重复排队，等窗口到期的那次写统一落盘（列表是实时快照，不会漏）
  }

  private clearFailedTasksFlushTimer(): void {
    if (this.failedTasksFlushTimer !== undefined) {
      clearTimeout(this.failedTasksFlushTimer);
      this.failedTasksFlushTimer = undefined;
    }
  }

  private log(msg: string, level: PipelineEvent["level"] = "info", step = "管线"): void {
    this.input.log({ step, message: msg, level, at: Date.now() });
  }

  private get options(): GenerationOptions {
    return this.input.options;
  }

  private get feedback(): StageFeedback {
    return this.input.feedback ?? {};
  }

  private async readCachedJson<T>(file: string): Promise<T | null> {
    let exists = false;
    try {
      exists = await tauri.pathExists(file);
    } catch {
      return null;
    }
    if (!exists) return null;
    try {
      const { text } = await tauri.readTextFile(file);
      return JSON.parse(text) as T;
    } catch (e) {
      // 文件存在但读/解析失败：不能静默当成“没有缓存”——否则会整段重跑（白花钱）
      // 或误判状态；打 warn 带路径方便定位，返回值语义仍是 null（缓存缺失）
      logger.warn("pipeline", `缓存文件损坏，已按缺失处理：${file}`, { error: errMsg(e).slice(0, 200) });
      return null;
    }
  }

  /** 1305：剧本缓存每次命中跑 shape 校验，畸形按 cache-miss 警告重生成。
   * 合法 JSON 但缺 scenes 此前直接赋值，applyVideoOptions/ensureUniqueSceneIds 遍历即 TypeError，
   * 落在生成 try 外 → Promise.all 整体失败且报错不透明。 */
  private async readCachedScript(file: string): Promise<ChapterScript | null> {
    const raw = await this.readCachedJson<unknown>(file);
    if (!raw) return null;
    try {
      return parseChapterScript(raw);
    } catch (e) {
      logger.warn("pipeline", `剧本缓存结构非法，已按缺失处理（将重生成）：${file}`, {
        error: errMsg(e).slice(0, 200),
      });
      return null;
    }
  }

  /* ---------- 从磁盘恢复中间产物（供分阶段运行） ---------- */

  private async loadCards(): Promise<ExtractionResult | null> {
    const base = `${this.input.outputDir}/.novel2vn`;
    for (const f of ["cards.json", "cards_demo.json"]) {
      const parsed = await this.readCachedJson<ExtractionResult>(`${base}/${f}`);
      // 1305：仅查 characters 数组不够，scenes/items 非数组同样会在下游遍历崩。缺失视为损坏按缺失处理。
      if (parsed && Array.isArray(parsed.characters)) {
        if ((parsed as { scenes?: unknown }).scenes !== undefined && !Array.isArray((parsed as { scenes?: unknown }).scenes)) {
          logger.warn("pipeline", `卡片缓存结构非法（scenes 非数组），已按缺失处理：${base}/${f}`);
          continue;
        }
        if ((parsed as { items?: unknown }).items !== undefined && !Array.isArray((parsed as { items?: unknown }).items)) {
          logger.warn("pipeline", `卡片缓存结构非法（items 非数组），已按缺失处理：${base}/${f}`);
          continue;
        }
        return parsed;
      }
    }
    return null;
  }

  /** 剧本缓存期望键：与 scriptWorker 的 cacheFile 公式完全一致（标题哈希＋正文指纹＋文风） */
  private expectedScriptRest(chapter: { title: string; text: string }, styleFrag: string): string {
    return scriptCacheRest(chapter.title, chapter.text, styleFrag);
  }

  private scriptStyleFrag(): string {
    return scriptFingerprint({
      style: this.options.scriptStyle,
      compressNarration: this.options.compressNarration,
      cardsFp: this.cardsFp,
    });
  }

  /** 卡片指纹（缓存键的一部分）：提取阶段拿到卡片后立即计算；卡片 id/名称变化 → 旧剧本自动失效 */
  private cardsFp = "";

  private refreshCardsFp(cards: ExtractionResult | undefined): void {
    this.cardsFp = cards ? cardsFingerprint(cards) : "";
  }

  /** 作品标题解析：导出标题 → 卡片标题 → 输出目录名 → 文件名（过滤「175812 gbk」这类垃圾串） */
  private titleFor(cardsTitle?: string): string {
    return resolveProjectTitle({
      exportTitle: this.options.exportTitle,
      cardsTitle,
      outputDir: this.input.outputDir,
      fileName: this.input.novel.fileName,
    });
  }

  /**
   * 剧本缓存文件分类：
   * valid（与当前章节标题＋正文＋文风匹配，可用）/
   * legacy（旧版无正文指纹，无法判定新旧，兼容保留并提示重跑）/
   * stale（新格式但指纹失配＝重分章/改标题正文/换文风后残留，必须忽略并可清理）/
   * ignore（非剧本缓存文件）
   */
  private classifyScriptCache(
    name: string,
    expectedByIndex: Map<number, string>,
    demo?: boolean,
  ): { kind: "valid" | "legacy" | "stale" | "ignore"; chapterPos: number } {
    // 段缓存文件（script_chN_partKofT_*.json）由剧本分段落盘自管（命中/过期/清理）：
    // 这里一律 ignore，否则它的 rest 按整章口径必判 stale，会误删断点
    if (isScriptPartFileName(name)) return { kind: "ignore", chapterPos: -1 };
    const m = name.match(/^script(_demo)?_ch(\d+)_(.+)\.json$/);
    if (!m) return { kind: "ignore", chapterPos: -1 };
    const n = parseInt(m[2], 10) - 1;
    const rest = m[3];
    const expected = expectedByIndex.get(n);
    // demo/正式隔离：同文同风时两套缓存指纹体相同，不隔离会被对方覆盖命中
    if (demo !== undefined && !!m[1] !== demo) {
      // 非本模式的有效键按过期处理（不清，load 时忽略；prune 只清 stale——此处归 stale 会被删！
      // 为保险起见归 ignore，让 prune 放过它）
      return { kind: "ignore", chapterPos: n };
    }
    if (expected !== undefined && rest === expected) return { kind: "valid", chapterPos: n };
    if (rest.includes("_t")) return { kind: "stale", chapterPos: n };
    return { kind: "legacy", chapterPos: n };
  }

  private async loadChaptersFiltered(
    working: { index: number; title: string; text: string }[],
    styleFrag: string,
    demo?: boolean,
  ): Promise<{ chapters: ChapterScript[]; rawCount: number; staleCount: number; legacyCount: number }> {
    const expectedByIndex = new Map(working.map((c) => [c.index, this.expectedScriptRest(c, styleFrag)] as [number, string]));
    const workingByIndex = new Map(working.map((c) => [c.index, c] as const));
    const chapters: ChapterScript[] = [];
    let rawCount = 0;
    let staleCount = 0;
    let legacyCount = 0;
    try {
      const entries = await tauri.listDir(this.cacheRoot);
      const files = entries
        .filter((e) => !e.isDir && /^script(_demo)?_ch\d+_/.test(e.name) && !isScriptPartFileName(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      // 同一 chapter 多文件：valid 优先，其次 legacy（字典序最新）；stale 直接忽略
      const picked = new Map<number, { path: string; legacy: boolean }>();
      for (const f of files) {
        rawCount++;
        const { kind, chapterPos } = this.classifyScriptCache(f.name, expectedByIndex, demo);
        if (kind === "ignore" || kind === "stale") {
          if (kind === "stale") staleCount++;
          continue;
        }
        if (kind === "legacy") {
          // legacy 无正文指纹，只能靠序号+标题人工对齐：序号越界说明是旧小说残留
          //（如旧版 15 章、现在 10 章），若接受会在 chapters[旧序号] 处复活出不存在的章节
          if (!workingByIndex.has(chapterPos)) {
            staleCount++;
            continue;
          }
          legacyCount++;
        }
        const prev = picked.get(chapterPos);
        if (!prev) {
          picked.set(chapterPos, { path: f.path, legacy: kind === "legacy" });
        } else if (kind === "valid") {
          // valid 永远覆盖 legacy
          picked.set(chapterPos, { path: f.path, legacy: false });
        } else if (prev.legacy) {
          // legacy 之间取字典序最新（files 已排序，后者覆盖前者）
          picked.set(chapterPos, { path: f.path, legacy: true });
        }
        // 已有 valid 时后来的 legacy 直接丢弃
      }
      const ordered = [...picked.entries()].sort((a, b) => a[0] - b[0]);
      for (const [, { path, legacy }] of ordered) {
        try {
          const { text } = await tauri.readTextFile(path);
          const sc = parseChapterScript(JSON.parse(text));
          if (legacy) {
            // 序号之外再校标题：重分章后旧文件可能落在同序号但内容已不是那一章；
            // 对不上就按过期忽略，宁可重生成也不混入错章内容
            const wc = workingByIndex.get(sc.chapter);
            if (!wc || normalizeTitle(sc.title) !== normalizeTitle(wc.title)) {
              staleCount++;
              continue;
            }
          }
          chapters[sc.chapter] = sc;
        } catch (e) {
          // 单个缓存损坏不再静默：打日志方便定位是哪一章坏了
          const { log } = await import("../utils/logger");
          log.warn("pipeline", `剧本缓存损坏已跳过：${path}`, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      return { chapters: chapters.filter(Boolean), rawCount, staleCount, legacyCount };
    } catch {
      return { chapters: [], rawCount, staleCount, legacyCount };
    }
  }

  /**
   * 章节键映射统计（纯计算，供落盘与剪枝/核对复用）：
   * novel index → 位置（启用章序号）、该章去重后的 scene.id 列表、该位置的配音键全集。
   *
   * 三个口径必须与产出侧完全一致，否则下游按键反查全部落空：
   * ① 位置 = 该章在「启用章按 novel 顺序」里的序号（产出侧的重编号就是这个顺序，与本次实际处理了哪些章无关）；
   * ② scene.id = 把所有章节按 novel 顺序一起跑一次 dedupeSceneIdsAcrossChapters 的结果——
   *    产出侧也是按这个顺序逐章 dedupe 的，所以对同一份小说这份结果可复现；
   * ③ 配音键 = vocalKeysForChapters（含长台词分段 _pN），章节号用位置。
   *
   * 传入的 `produced` 是本次实际产出的章节（已重编号 + 已去重，chapter 字段＝位置），
   * 它的 scene.id 直接取用，保证映射与真实产物零漂移。
   */
  private buildChapterKeysForRun(
    working: { index: number; title: string; text: string; enabled?: boolean }[],
    produced: ChapterScript[],
    disabledScripts: ChapterScript[] = [],
  ): ChapterKeysFile | null {
    const active = working.filter((c) => c.enabled !== false);
    if (!active.length) return null;
    const posByIndex: Record<string, number> = {};
    active.forEach((c, i) => { posByIndex[String(c.index)] = i; });
    // 产出侧场景：启用章用本次真实产出的（已去重），停用章用磁盘缓存里的（去重前），
    // 两者拼成**完整章节序**后再跑一次去重——这样停用章也能拿到它在产出侧本该有的 id
    // （如 s3_2），否则剪枝保留集保护不住它的真实键（停用再启用后缺背景/无配音）。
    const byIndex = new Map<number, ChapterScript["scenes"]>();
    for (const c of produced) {
      const idx = active[c.chapter]?.index;
      if (idx !== undefined) byIndex.set(idx, c.scenes);
    }
    for (const s of disabledScripts) if (!byIndex.has(s.chapter)) byIndex.set(s.chapter, s.scenes);
    const deduped: { chapter: number; scenes: ChapterScript["scenes"] }[] = [...byIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, scenes]) => ({ chapter: index, scenes }));
    dedupeSceneIdsAcrossChapters(deduped as unknown as ChapterScript[]);
    const sceneIdsByIndex: Record<string, string[]> = {};
    for (const c of deduped) sceneIdsByIndex[String(c.chapter)] = c.scenes.map((s) => s.id);
    const vocalKeysByPos: Record<string, string[]> = {};
    for (const c of produced) vocalKeysByPos[String(c.chapter)] = vocalKeysForChapters([c]);
    return {
      version: 1,
      novelFp: this.novelFp,
      demo: !this.input.llm?.apiKey,
      posByIndex,
      sceneIdsByIndex,
      vocalKeysByPos,
      at: "",
    };
  }

  /** 剪枝保留集补全：读回停用章的缓存剧本（只读 scene/cg/vocal 键，不参与组装）。
   * 停用章剧本不在 chapters 里，不补则其 bg/cg/vocal 映射被当过期删掉（重启用后只跑组装即缺背景/配音）。
   * 读失败返回 null（未知即不剪，宁可误留——剪前有备份 + 素材页一键清理可收尾）。 */
  private async loadDisabledScriptsForPrune(
    working: { index: number; title: string; text: string; enabled?: boolean }[],
    demo: boolean,
  ): Promise<ChapterScript[] | null> {
    const disabledIdx = new Set(working.filter((c) => c.enabled === false).map((c) => c.index));
    if (!disabledIdx.size) return [];
    try {
      const loaded = await this.loadChaptersFiltered(working, this.scriptStyleFrag(), demo);
      return loaded.chapters.filter((c) => disabledIdx.has(c.chapter));
    } catch {
      return null;
    }
  }

  /** 清理过期剧本缓存（重分章/重翻译/改标题正文/换文风后残留的失配文件），返回删除数；旧版无指纹文件保留 */  private async pruneStaleScriptCache(
    working: { index: number; title: string; text: string }[],
    styleFrag: string,
    demo?: boolean,
  ): Promise<number> {
    const expectedByIndex = new Map(working.map((c) => [c.index, this.expectedScriptRest(c, styleFrag)] as [number, string]));
    let deleted = 0;
    try {
      const entries = await tauri.listDir(this.cacheRoot);
      for (const e of entries) {
        if (e.isDir || !/^script(_demo)?_ch\d+_/.test(e.name)) continue;
        // 段缓存由剧本阶段自管（失配自清），这里只清整章过期文件，别碰断点
        if (isScriptPartFileName(e.name)) continue;
        if (this.classifyScriptCache(e.name, expectedByIndex, demo).kind === "stale") {
          await tauri.removePath(e.path).catch(() => {});
          deleted++;
        }
      }
    } catch {
      /* 目录不存在 */
    }
    return deleted;
  }

  private async loadAssetMap(): Promise<AssetMap | null> {
    const file = `${this.input.outputDir}/.novel2vn/assets.json`;
    return await tauri.pathExists(file) ? readAssetMap(this.input.outputDir) : null;
  }

  private async loadMeta(): Promise<ProjectMeta | null> {
    return this.readCachedJson<ProjectMeta>(`${this.input.outputDir}/.novel2vn/meta.json`);
  }

  /** 是否已存在游戏成品：meta.json / build.json / game/scene/*.txt 任一存在即视为“有成品”。
   * 旧实现只看 meta.json：部分旧项目或中断项目有场景文件却缺 meta，会被误判为全新项目，
   * 组装保护失效，缺失章节的旧场景被静默删除。 */
  private async gameArtifactsExist(): Promise<boolean> {
    if (await this.loadMeta()) return true;
    try {
      if (await tauri.pathExists(`${this.input.outputDir}/build.json`)) return true;
      const entries = await tauri.listDir(`${this.input.outputDir}/game/scene`);
      return entries.some((e) => !e.isDir && /\.txt$/i.test(e.name));
    } catch {
      return false;
    }
  }

  private async persistAssets(assets: RenderAssets): Promise<void> {
    await updateAssetMap(this.input.outputDir, (existing) => {
      Object.assign(existing.bg, assets.bg);
      Object.assign(existing.cg, assets.cg);
      Object.assign(existing.figure, assets.figure);
      Object.assign(existing.item, assets.item);
      Object.assign(existing.vocal, assets.vocal);
    });
  }

    /** 删除改移入回收站：.novel2vn/trash/<时间>/ 下只保留最近 2 轮，误删可找回。
   * （曾经直接删除：一次退化重提就丢了全书人物图文件，只能花钱重画。） */
  private async trashPaths(paths: string[]): Promise<number> {
    if (!paths.length) return 0;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const trashRound = `${this.input.outputDir}/.novel2vn/trash/${stamp}`;
    let moved = 0;
    try {
      await tauri.mkdirAll(trashRound);
      for (const p of paths) {
        const name = p.split(/[\\/]/).pop() || "";
        if (!name) continue;
        try {
          await tauri.copyFile(p, `${trashRound}/${name}`);
          await tauri.removePath(p).catch(() => {});
          moved++;
        } catch {
          /* 单个失败跳过 */
        }
      }
      const parent = `${this.input.outputDir}/.novel2vn/trash`;
      const entries = await tauri.listDir(parent).catch(() => []);
      const rounds = entries.filter((e) => e.isDir).map((e) => e.name).sort();
      while (rounds.length > 2) {
        const old = rounds.shift()!;
        await tauri.removePath(`${parent}/${old}`).catch(() => {});
      }
    } catch {
      /* 回收站不可用：已移动的计数保留 */
    }
    return moved;
  }

  /** 卡片变化后使依赖卡片的缓存失效（分级）：
   * 有新旧卡片时只处理「被删除/外貌变化」的角色与物品对应图片文件，剧本缓存保留
   * （与卡片编辑页 saveEditedCards 同策略，避免改一句小传就全书重跑）；
   * 无旧卡片（首跑/缓存丢失）时沿用旧的全量清理。失效文件移入回收站而非删除。
   * 返回清理数。 */
  private async invalidateAfterCardsChange(oldCards?: ExtractionResult, newCards?: ExtractionResult): Promise<{ script: number; images: number }> {
    if (oldCards && newCards) {
      const oldChars = new Map(oldCards.characters.map((c) => [c.id, c]));
      const newChars = new Map(newCards.characters.map((c) => [c.id, c]));
      const deadCharIds = new Set<string>();
      for (const [id, oc] of oldChars) {
        const nc = newChars.get(id);
        if (!nc) {
          deadCharIds.add(id);
          continue;
        }
        if (oc.imagePrompt !== nc.imagePrompt || oc.threeViewPrompt !== nc.threeViewPrompt
          || JSON.stringify(oc.actions ?? []) !== JSON.stringify(nc.actions ?? [])
          || JSON.stringify((oc as { costumes?: unknown }).costumes ?? []) !== JSON.stringify((nc as { costumes?: unknown }).costumes ?? [])
          || JSON.stringify((oc as { emotions?: unknown }).emotions ?? []) !== JSON.stringify((nc as { emotions?: unknown }).emotions ?? [])) {
          deadCharIds.add(id);
        }
      }
      const oldItems = new Map(oldCards.items.map((i) => [i.id, i]));
      const newItems = new Map(newCards.items.map((i) => [i.id, i]));
      const deadItemIds = new Set<string>();
      for (const [id, oi] of oldItems) {
        const ni = newItems.get(id);
        if (!ni || oi.imagePrompt !== ni.imagePrompt) deadItemIds.add(id);
      }
      let images = 0;
      if (deadCharIds.size > 0 || deadItemIds.size > 0) {
        // 现存 id 的文件归属集合：删文件时必须排除仍被其它存活 id 前缀命中的文件
        //（如 id "a" 与 "a_b" 的 figure 文件都会命中前缀 figure_a_，后者不能误删；
        // 注意存活集合要剔除本次已判死刑的 id，否则改了外貌的角色旧图永远删不掉）
        const liveIds = [...newChars.keys()].filter((id) => !deadCharIds.has(id));
        const liveItemIds = [...newItems.keys()].filter((id) => !deadItemIds.has(id));
        const liveFigurePrefix = liveIds.map((id) => `figure_${sanitizeId(id).toLowerCase()}_`);
        const liveThreeview = new Set(liveIds.map((id) => `threeview_${sanitizeId(id).toLowerCase()}`));
        const liveItem = new Set(liveItemIds.map((id) => `item_${sanitizeId(id).toLowerCase()}`));
        const deadFigurePrefix = [...deadCharIds].map((id) => `figure_${sanitizeId(id).toLowerCase()}_`);
        const deadThreeview = new Set([...deadCharIds].map((id) => `threeview_${sanitizeId(id).toLowerCase()}`));
        const deadItem = new Set([...deadItemIds].map((id) => `item_${sanitizeId(id).toLowerCase()}`));
        const baseNoExt = (name: string): string => stripImageExt(name);
        const victims: string[] = [];
        try {
          const imgDir = `${this.cacheRoot}/images`;
          const entries = await tauri.listDir(imgDir);
          for (const e of entries) {
            if (e.isDir) continue;
            const lower = e.name.toLowerCase();
            const base = baseNoExt(lower);
            let dead = false;
            if (lower.startsWith("figure_")) {
              const hitDead = deadFigurePrefix.some((pre) => lower.startsWith(pre));
              const hitLive = liveFigurePrefix.some((pre) => lower.startsWith(pre));
              dead = hitDead && !hitLive;
            } else if (lower.startsWith("threeview_")) {
              dead = deadThreeview.has(base) && !liveThreeview.has(base);
            } else if (lower.startsWith("item_")) {
              dead = deadItem.has(base) && !liveItem.has(base);
            }
            if (dead) victims.push(e.path);
          }
        } catch {
          /* images 目录不存在 */
        }
        images = await this.trashPaths(victims);
        // 文件移入回收站后同步删掉 assets.json 里对应的映射键：否则映射继续指向已删文件，
        // 渲染引用缺失、看板仍判「图已齐」，形成永远修不掉的死条目。
        // 存活 id 的键一律保留（figure_ 前缀会互相命中，如 id "a" 与 "a_b"）。
        let removedKeys = 0;
        await updateAssetMap(this.input.outputDir, (m) => {
          for (const k of Object.keys(m.figure)) {
            if (liveIds.some((id) => k === id || k.startsWith(`${id}_`))) continue;
            if ([...deadCharIds].some((id) => k === id || k.startsWith(`${id}_`))) {
              delete m.figure[k];
              removedKeys++;
            }
          }
          for (const k of Object.keys(m.item)) {
            // item 映射键就是物品 id：死刑 id 的键直接删（liveItemIds 已剔除死刑 id）
            if (!deadItemIds.has(k)) continue;
            delete m.item[k];
            removedKeys++;
          }
        });
        if (removedKeys > 0) {
          this.log(`已同步清理 ${removedKeys} 个失效素材映射键（对应文件已移入回收站，避免死条目继续引用缺失图片）`, "info", "提取");
        }
      }
      if (images > 0) {
        this.log(`卡片变化：${images} 个人物/物品图文件已移入回收站（.novel2vn/trash，保留最近 2 轮），对应图将在图像阶段重生成`, "warn", "提取");
      }
      return { script: 0, images };
    }
    let script = 0;
    let images = 0;
    const scriptVictims: string[] = [];
    const imageVictims: string[] = [];
    try {
      const entries = await tauri.listDir(this.cacheRoot);
      for (const e of entries) {
        if (!e.isDir && /^script(_demo)?_ch\d+_/.test(e.name)) {
          scriptVictims.push(e.path);
        }
      }
    } catch {
      /* 目录不存在 */
    }
    try {
      const imgDir = `${this.cacheRoot}/images`;
      const entries = await tauri.listDir(imgDir);
      for (const e of entries) {
        if (!e.isDir && /^(figure_|item_|threeview_)/.test(e.name)) {
          imageVictims.push(e.path);
        }
      }
    } catch {
      /* images 目录不存在 */
    }
    script = await this.trashPaths(scriptVictims);
    images = await this.trashPaths(imageVictims);
    if (script + images > 0) {
      this.log(`提取后失效清理：${script} 个剧本缓存 / ${images} 个人物物品图已移入回收站（.novel2vn/trash，保留最近 2 轮），对应内容将在下游阶段重生成`, "warn", "提取");
    }
    return { script, images };
  }

  private applyVideoOptions(script: ChapterScript): void {
    if (this.options.useVideoPoints) {
      // 0 = 不限制（与「生成内容 > 视频推荐点数上限（0 = 不限制）」文案一致）。
      // 旧实现把 0 当上限 0，默认设置下会把所有推荐位 slice 成空数组。
      const videoLimit = this.options.videoPointsPerChapter ?? 0;
      if (videoLimit > 0) {
        for (const scene of script.scenes) {
          if (scene.videoPoints && scene.videoPoints.length > videoLimit) {
            scene.videoPoints = scene.videoPoints.slice(0, videoLimit);
          }
        }
      }
    } else {
      for (const scene of script.scenes) {
        scene.videoPoints = [];
      }
    }
  }

  /* ---------- 分章：把未切章的全文交给 AI 分章（缓存于 .novel2vn/split.json） ---------- */

  private splitCacheFile(): string {
    return `${this.input.outputDir}/.novel2vn/split.json`;
  }

    /** 剧本保真核对并落盘（供剧本页逐条处理）：
   * 核对报告与剧本缓存同指纹（原文/标题/文风）；剧本重写覆盖同名文件，指纹不变，
   * 故重写后必须 force 重算，否则复用的是上一版剧本的旧报告。报告已存在且指纹一致、
   * 且剧本未重写时直接复用（含忽略表）。 */
  private async verifyAndPersistScript(
    chapter: { index: number; title: string; text?: string },
    script: ChapterScript,
    characters: { id: string; name: string }[],
    demo: boolean,
    styleFrag: string,
    // 刚写入新剧本后必须 force：核对报告只按原文/标题/文风寻址，
    // 不 force 会复用上一版剧本的旧核对结果（行号与结论全错版）
    force = false,
  ) {
    const verifyFile = scriptVerifyFileName(cacheDirFor(this.cacheRoot, ""), demo, chapter.index, chapter.title, chapter.text || "", styleFrag);
    const expectedFp = scriptCacheRest(chapter.title, chapter.text || "", styleFrag);
    const prev = await readScriptVerify(verifyFile);
    if (!force && prev && prev.textFp === expectedFp) return prev.result;
    const vr = verifyScriptAgainstSource(chapter.text || "", script.scenes, characters);
    await writeScriptVerify(verifyFile, {
      version: 1,
      chapterIndex: chapter.index,
      title: chapter.title,
      textFp: expectedFp,
      at: new Date().toISOString(),
      result: vr,
      // 忽略表必须随重算清空：verifyIssueKey 是**位置键**（场景序号:行序号:原因），
      // 剧本重写（保真不足自动重写、带意见重写、单章强制重写）后场景/行号整体位移，
      // 沿用旧 ignored 会把新剧本同一坐标上的真实存疑项当成"已忽略"从界面隐藏
      // （用户以为处理干净了，说话人张冠李戴进成片）。注意核对文件名只含原文/标题/文风指纹，
      // 剧本正文变化不会换文件，所以旧 ignored 一定会跨剧本版本继承——不能靠文件名区分。
      // 走到这里说明 result 是重算的（force，或指纹变了但剧本正文一致）；
      // 未 force 且指纹一致的情况在上面已经提前返回并保留了 ignored。
      ignored: [],
    }).catch(() => {});
    return vr;
  }

  private async loadSplitChapters(): Promise<{ chapters: ChapterInfo[]; method: SplitMethod | "legacy"; discarded: number } | null> {    const parsed = await this.readCachedJson<{ fp: string; chapters: ChapterInfo[]; method?: SplitMethod; discarded?: number }>(this.splitCacheFile());
    if (!parsed || !Array.isArray(parsed.chapters) || !parsed.chapters.length) return null;
    const currentFp = novelFingerprint(this.input.novel.fullText);
    if (parsed.fp !== currentFp) {
      logger.warn("pipeline", "分章缓存与当前小说内容不一致，已忽略", {
        cached: parsed.fp.slice(0, 12),
        current: currentFp.slice(0, 12),
      });
      return null;
    }
    return { chapters: parsed.chapters, method: parsed.method ?? "legacy", discarded: parsed.discarded ?? 0 };
  }

  /** 轻量读取分章来源（不过滤指纹，用于 UI 徽标展示；stale 表示小说内容已变、分章已过期） */
  async readSplitMeta(): Promise<{ method: SplitMethod | "legacy" | "import"; at?: string; discarded: number; stale: boolean } | null> {
    const parsed = await this.readCachedJson<{ fp: string; chapters: unknown[]; method?: SplitMethod; at?: string; discarded?: number }>(this.splitCacheFile());
    if (!parsed || !Array.isArray(parsed.chapters)) return null;
    return {
      method: parsed.method ?? "legacy",
      at: parsed.at,
      discarded: parsed.discarded ?? 0,
      stale: parsed.fp !== novelFingerprint(this.input.novel.fullText),
    };
  }

  private async runSplit(): Promise<ChapterInfo[]> {
    const fullText = this.input.novel.fullText;
    const fp = novelFingerprint(fullText);
    const force = this.input.forceStages?.includes("split") || this.feedback.split;
    const skipCache = this.options.skipCache;
    const hasLlm = !!this.input.llm?.apiKey;
    if (!force && !skipCache) {
      const cached = await this.loadSplitChapters();
      if (cached) {
        // 规则回退产物不再自动升级 AI 重切（曾无感知触发下游全作废）：
        // 直接复用旧分章并明示升级路径；用户在分章意见框填意见后点「AI 分章预览」即强制 AI 重切。
        if (cached.method === "fallback" && hasLlm) {
          this.input.log({
            step: "分章",
            message: "当前为旧规则回退分章（机械切分）且已配置文本 API：为保护下游缓存，本次仍复用旧分章。如需升级 AI 分章，在分章意见框填意见后点「AI 分章预览」（将强制重切，下游剧本/图像缓存作废重跑）",
            level: "warn",
            at: Date.now(),
          });
        }
        this.lastSplitMethod = cached.method;
        this.lastSplitDiscarded = cached.discarded;
        this.input.log({
          step: "分章",
          message: `[缓存] 复用已分章结果（${cached.chapters.length} 章，来源：${cached.method === "ai" ? "AI 分章" : cached.method === "fallback" ? "规则回退" : "旧版缓存"}）`,
          level: "info",
          at: Date.now(),
        });
        return this.applyNovelEnabled(cached.chapters);
      }
    }
    if (!hasLlm) {
      this.input.log({
        step: "分章",
        message: "未配置文本 LLM API，分章降级为规则回退（按标题正则机械切分：不断超长章、不丢弃后记/插图、不合并碎章）。如需 AI 分章请先在「API 配置」页配置文本 API",
        level: "warn",
        at: Date.now(),
      });
    } else {
      this.input.log({
        step: "分章",
        message: "开始 AI 分章（识别章节标题、丢弃杂项、拆超长章、合并碎章）…",
        level: "info",
        at: Date.now(),
      });
    }
    const feedback = this.feedback.split;
    const out: { method?: SplitMethod; stats?: SplitStats } = {};
    // 分章选项（用户可配）：碎章合并阈值（0=不合并）＋保留后记/番外/特典/插图等特殊章
    const splitOpts: AiSplitOptions = {
      minChapterChars: this.options.splitMinChapterChars,
      keepSpecials: this.options.splitKeepSpecials,
    };
    const chapters = await withTextRetry(
      () => splitNovelForPipeline(this.input.llm!, fullText, this.onUsageCb, feedback, concurrencyFor(this.input.llm, "llm"), out, splitOpts),
      {
        isAborted: () => this.aborted,
        onRetry: (attempt, delay, e) =>
          this.input.log({
            step: "分章",
            message: `AI 分章失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
            level: "warn",
            at: Date.now(),
          }),
      },
    );
    const method = out.method ?? "fallback";
    const discarded = out.stats?.discarded ?? 0;
    this.lastSplitMethod = method;
    this.lastSplitDiscarded = discarded;
    await tauri.mkdirAll(this.cacheRoot);
    await tauri.writeTextFile(this.splitCacheFile(), JSON.stringify({ fp, chapters, method, at: new Date().toISOString(), discarded }, null, 2));
    this.input.log({
      step: "分章",
      message: method === "ai"
        ? `AI 分章完成：共 ${chapters.length} 章${discarded > 0 ? `（已丢弃 ${discarded} 个杂项块：${(out.stats?.discardedSamples ?? []).slice(0, 3).join("、")}${discarded > 3 ? "…" : ""}；后记/番外/特典/插图被丢了就在这里，如需保留请开「保留特殊章节」重切）` : ""}${(out.stats?.mergedTiny ?? 0) > 0 ? `（碎章合并 ${out.stats!.mergedTiny} 个；阈值 ${this.options.splitMinChapterChars ?? 3000} 字，设 0 可关闭合并）` : ""}${(out.stats?.keptSpecials ?? 0) > 0 ? `（保留特殊章 ${out.stats!.keptSpecials} 个）` : ""}`
        : `规则回退分章完成：共 ${chapters.length} 章（机械切分，未做杂项丢弃/超长拆分/碎章合并）`,
      level: "success",
      at: Date.now(),
    });
    // 重新分章：章节序号与旧分章不再一一对应，按序号继承停用标记会停错章 → 全启用并提示复核
    return this.applyNovelEnabled(chapters, false);
  }

  /** split.json 不存 enabled（追加分支的注释也承认这点）：复用分章缓存/新分章结果时，
   *  按当前小说同序号章节的标记恢复停用状态，否则默认全量流程会把停用章复活并写回成品游戏。
   *  inheritByIndex=false（刚重切完）时不继承：重切后序号含义已变，旧停用标记会套到别的章上，
   *  一律恢复全启用由用户复核，避免“想停第 3 章结果停了第 7 章”这种静默错误。 */
  private applyNovelEnabled(chapters: ChapterInfo[], inheritByIndex = true): ChapterInfo[] {
    const novelChapters = this.input.novel.chapters || [];
    if (!inheritByIndex) {
      if (novelChapters.some((c) => c.enabled === false)) {
        this.input.log({
          step: "分章",
          message: "重新分章后章节序号已变化：原「停用」标记不再按序号继承，本次已全部启用；请在章节列表复核并按需重新停用",
          level: "warn",
          at: Date.now(),
        });
      }
      for (const c of chapters) c.enabled = true;
      return chapters;
    }
    const enabledByIndex = new Map(novelChapters.map((c) => [c.index, c.enabled]));
    for (const c of chapters) {
      const enabled = enabledByIndex.get(c.index);
      if (enabled === false) c.enabled = false;
      else if (enabled === true) c.enabled = true;
    }
    return chapters;
  }

  /* ---------- 纯追加分章：旧章原样保留，只对新增文本分章 ---------- */

  private async runAppendSplit(baseFullText: string, tailRaw: string): Promise<ChapterInfo[]> {
    const tail = tailRaw.replace(/\r/g, "").replace(/^\s+/, "").replace(/\s+$/, "");
    if (!tail) throw new Error("追加内容为空，已中止");
    const parsed = await this.readCachedJson<{ fp: string; chapters: ChapterInfo[]; method?: SplitMethod; discarded?: number }>(
      this.splitCacheFile(),
    );
    if (!parsed || !Array.isArray(parsed.chapters) || !parsed.chapters.length) {
      throw new Error("项目还没有已分章结果，无法追加：请先正常生成一次（至少跑完分章），再追加新章节");
    }
    if (parsed.fp !== novelFingerprint(baseFullText)) {
      throw new Error("原文与分章缓存对不上（可能更换过小说或重分过章），追加已中止：请走全量流程，或确认原文无误后重试");
    }
    const oldChapters = parsed.chapters.map((c, i) => ({ ...c, index: i }));
    // 停用标记保留：split.json 不存 enabled，按当前小说同序号章节的标记恢复，避免追加复活已停用章
    {
      const enabledByIndex = new Map((this.input.novel.chapters || []).map((c) => [c.index, c.enabled]));
      for (const c of oldChapters) {
        if (enabledByIndex.get(c.index) === false) c.enabled = false;
      }
    }
    const newFull = joinAppendText(baseFullText, tail);
    const newFp = novelFingerprint(newFull);
    // 只对新增部分分章（与 runSplit 同重试/并发模型；无 LLM 时规则回退）
    const out: { method?: SplitMethod; stats?: SplitStats } = {};
    const hasLlm = !!this.input.llm?.apiKey;
    if (hasLlm) {
      this.input.log({
        step: "分章",
        message: `增量追加：旧 ${oldChapters.length} 章原样保留，只对新增约 ${tail.length} 字分章…`,
        level: "info",
        at: Date.now(),
      });
    }
    const tailChapters = await withTextRetry(
      () => splitNovelForPipeline(this.input.llm!, tail, this.onUsageCb, this.feedback.split, concurrencyFor(this.input.llm, "llm"), out, {
        minChapterChars: this.options.splitMinChapterChars,
        keepSpecials: this.options.splitKeepSpecials,
      }),
      {
        isAborted: () => this.aborted,
        onRetry: (attempt, delay, e) =>
          this.input.log({
            step: "分章",
            message: `增量分章失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
            level: "warn",
            at: Date.now(),
          }),
      },
    );
    if (!tailChapters.length) throw new Error("新增部分分章结果为空，已中止（旧章节未动）");
    tailChapters.forEach((c, i) => {
      c.index = oldChapters.length + i;
    });
    const method = out.method ?? "fallback";
    const discarded = out.stats?.discarded ?? 0;
    this.lastSplitMethod = method;
    this.lastSplitDiscarded = discarded;
    this.appendedIndexes = tailChapters.map((c) => c.index);
    // B07：留存新增章节原文——提取阶段要按目标语言逐章取译文（与旧卡同源），而不是直接用原文提取
    this.appendedRawChapters = tailChapters.map((c) => ({ ...c }));
    const working = [...oldChapters, ...tailChapters];
    await tauri.mkdirAll(this.cacheRoot);
    await tauri.writeTextFile(this.splitCacheFile(), JSON.stringify({ fp: newFp, chapters: working, method, at: new Date().toISOString(), discarded }, null, 2));
    this.input.log({
      step: "分章",
      message: `增量分章完成：保留旧 ${oldChapters.length} 章，新增 ${tailChapters.length} 章（第 ${oldChapters.length + 1}～${working.length} 章），共 ${working.length} 章`,
      level: "success",
      at: Date.now(),
    });
    return working;
  }

  /** B07：追加提取的文本来源——与旧卡片保持同源。
   * 已设置目标语言时，旧卡来自译文，新卡若从原文提取会出现新旧卡片语言不一致。
   * 这里按分章时记录的新章原文，逐章用 runTranslation 的同一缓存键
   * （translate_{lang}_{titleHash(title)}_{titleHash(text)}.json）取译文：命中即 0 计费；
   * 缺失则补翻并落盘；单章翻译失败回退该章原文并 warn（新卡可能与旧卡语言不一致）。 */
  private async appendTailForExtract(rawTail: string, lang: string): Promise<string> {
    const cfg = this.input.llm;
    const raw = this.appendedRawChapters;
    if (!cfg?.apiKey || !raw.length) return rawTail;
    const parts: string[] = [];
    let failed = 0;
    for (const ch of raw) {
      this.checkAbort();
      const cacheFile = this.translateCacheFile(lang, ch);
      const cached = await this.readCachedJson<{ title: string; text: string }>(cacheFile);
      if (cached) {
        parts.push(cached.text);
        continue;
      }
      try {
        const tr = await withTextRetry(() => translateChapter(cfg, ch, lang, this.onUsageCb, this.feedback.translate), {
          isAborted: () => this.aborted,
          onRetry: (attempt, delay, e) =>
            this.input.log({
              step: "提取",
              message: `新增章节翻译失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
              level: "warn",
              at: Date.now(),
            }),
        });
        await tauri.writeTextFile(cacheFile, JSON.stringify(tr, null, 2));
        parts.push(tr.text);
      } catch (e) {
        failed++;
        this.input.log({
          step: "提取",
          message: `新增章节「${ch.title}」翻译失败，已回退原文参与提取：新卡可能与旧卡语言不一致（${errMsg(e).slice(0, 100)}）；建议补跑翻译阶段后重新追加`,
          level: "warn",
          at: Date.now(),
        });
        parts.push(ch.text);
      }
    }
    if (failed) {
      this.input.log({
        step: "提取",
        message: `增量提取：${failed} 个新增章节没有译文（已回退原文），新卡可能与旧卡语言不一致`,
        level: "warn",
        at: Date.now(),
      });
    }
    return parts.join("\n\n");
  }

  /* ---------- 翻译：把小说章节翻译为目标语言（缓存于 .novel2vn/translate/，不被提取指纹清理） ---------- */

  // 翻译缓存键只用语言＋标题＋正文哈希（不含章节序号）：旧键含 ch 序号，
  // 重分章编号一变就全重翻。相同标题正文的章节共用一份译文，无影响。
  private translateCacheFile(lang: string, ch: { index: number; title: string; text: string }): string {
    return `${this.input.outputDir}/.novel2vn/translate/translate_${lang}_${titleHash(ch.title)}_${titleHash(ch.text)}.json`;
  }

  /** 一次性清理旧版带序号的翻译缓存（translate_<lang>_ch<序号>_…），新键命中不再需要它们 */
  private async purgeLegacyTranslateCache(lang: string): Promise<number> {
    let deleted = 0;
    try {
      const dir = `${this.input.outputDir}/.novel2vn/translate`;
      const entries = await tauri.listDir(dir);
      const langEsc = lang.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const e of entries) {
        if (!e.isDir && new RegExp(`^translate_${langEsc}_ch\\d+_`).test(e.name)) {
          await tauri.removePath(e.path).catch(() => {});
          deleted++;
        }
      }
    } catch {
      /* 目录不存在 */
    }
    return deleted;
  }

  private async runTranslation(chapters: ChapterInfo[], lang: string): Promise<ChapterInfo[]> {
    const cfg = this.input.llm!;
    const dir = `${this.input.outputDir}/.novel2vn/translate`;
    await tauri.mkdirAll(dir);
    const force = this.input.forceStages?.includes("translate") || !!this.feedback.translate;
    const feedback = this.feedback.translate;
    const out: ChapterInfo[] = [];
    const total = chapters.length;
    let done = 0;
    const emitProgress = (title: string): void => {
      done++;
      this.input.log({
        step: "翻译",
        message: `进度 ${done}/${total}：${title}`,
        level: "info",
        at: Date.now(),
        progress: { done, total, label: title },
      });
    };
    const results: (ChapterInfo | null)[] = new Array(total);
    // 逐章翻译并发生成（并发数来自文本 API 配置；缓存命中直接复用，失败保留原文继续）
    const concurrency = concurrencyFor(this.input.llm, "llm");
    // 旧版带序号翻译缓存一次性清理（键已改为去序号，新文件会重新生成）
    void this.purgeLegacyTranslateCache(lang).then((n) => {
      if (n > 0) {
        this.input.log({ step: "翻译", message: `已清理 ${n} 个旧版翻译缓存（序号键已废除，命中新键后自动重建）`, level: "info", at: Date.now() });
      }
    });
    let idx = 0;
    const worker = async (): Promise<void> => {
      while (idx < chapters.length) {
        const pos = idx++;
        const ch = chapters[pos];
        this.checkAbort();
        const cacheFile = this.translateCacheFile(lang, ch);
        let cached: { title: string; text: string } | null = null;
        if (!force) {
          cached = await this.readCachedJson<{ title: string; text: string }>(cacheFile);
        }
        if (cached) {
          this.input.log({
            step: "翻译",
            message: `[缓存] 第 ${ch.index + 1} 章译文：${cached.title}`,
            level: "info",
            at: Date.now(),
          });
          emitProgress(cached.title);
          results[pos] = { ...ch, title: cached.title, text: cached.text };
          continue;
        }
        this.input.log({
          step: "翻译",
          message: `翻译第 ${ch.index + 1} 章：${ch.title}`,
          level: "info",
          at: Date.now(),
        });
        try {
          const tr = await withTextRetry(
            () => translateChapter(cfg, ch, lang, this.onUsageCb, feedback),
            {
              isAborted: () => this.aborted,
              onRetry: (attempt, delay, e) =>
                this.input.log({
                  step: "翻译",
                  message: `第 ${ch.index + 1} 章翻译失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
                  level: "warn",
                  at: Date.now(),
                }),
            },
          );
          await tauri.writeTextFile(cacheFile, JSON.stringify(tr, null, 2));
          emitProgress(tr.title);
          results[pos] = { ...ch, title: tr.title, text: tr.text };
          this.succeededTaskIds.add(`translate_${ch.index + 1}`);
        } catch (e) {
          this.recordFailure({
            id: `translate_${ch.index + 1}`,
            kind: "llm",
            step: "翻译",
            message: `第 ${ch.index + 1} 章：${errMsg(e)}`,
            at: Date.now(),
          });
          this.input.log({
            step: "翻译",
            message: `第 ${ch.index + 1} 章翻译失败，已保留原文继续（可在「失败项」定位重试）：${errMsg(e).slice(0, 100)}`,
            level: "warn",
            at: Date.now(),
            taskId: `translate_${ch.index + 1}`,
            taskKind: "llm",
          });
          results[pos] = ch;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
    for (const item of results) if (item) out.push(item);
    // 1311：翻译失败保留原文时此前恒 success 全绿，下游在混合语言上烧钱。失败数>0 改 warn 明示。
    const translateFailed = this.failedTasks.filter((f) => f.id.startsWith("translate_")).length;
    this.input.log({
      step: "翻译",
      message: translateFailed > 0
        ? `翻译完成：${out.length} 章 → ${languageName(lang)}（其中 ${translateFailed} 章失败已保留原文混入，后续将中英混杂，请在「失败项」重试补译）`
        : `翻译完成：${out.length} 章 → ${languageName(lang)}`,
      level: translateFailed > 0 ? "warn" : "success",
      at: Date.now(),
    });
    return out;
  }

  /** 从磁盘恢复译文缓存：返回命中/缺失章节数，供调用方对「部分命中=原文混用」给出明确警告 */
  private async loadTranslation(
    chapters: ChapterInfo[],
    lang: string,
  ): Promise<{ chapters: ChapterInfo[]; hits: number; missing: number } | null> {
    const out: ChapterInfo[] = [];
    let hits = 0;
    for (const ch of chapters) {
      const cached = await this.readCachedJson<{ title: string; text: string }>(this.translateCacheFile(lang, ch));
      if (cached) {
        out.push({ ...ch, title: cached.title, text: cached.text });
        hits++;
      } else {
        out.push(ch);
      }
    }
    return hits ? { chapters: out, hits, missing: chapters.length - hits } : null;
  }

  /** novel index → 当前 chapters 数组位置（重编号后 chapter.chapter 即位置，与图片/配音 scope 同口径）。
   * 无章节映射（空项目）时按同值兜底，避免强制集落空。 */
  private chapterPositions(novelIndexes: Iterable<number>): Set<number> {
    const wanted = new Set(novelIndexes);
    const out = new Set<number>();
    if (!this.activeChapterIndexes.length) {
      for (const i of wanted) out.add(i);
      return out;
    }
    this.activeChapterIndexes.forEach((novelIdx, pos) => {
      if (wanted.has(novelIdx)) out.add(pos);
    });
    return out;
  }

  /** 分部分重跑的章节集：rerunChapters（本次处理范围，null/undefined = 全部）
   * 与 forceXxxChapters（只强制重跑某一部分）取并集；都为空时返回 null（=全部章节）。
   * 让「只重画本章图」「只重配本章音」不必再连带重写整章剧本。 */
  private requestedChapters(forceChapters?: number[]): Set<number> | null {
    const base = Array.isArray(this.options.rerunChapters) ? this.options.rerunChapters : null;
    const forced = Array.isArray(forceChapters) ? forceChapters : [];
    if (base === null && forced.length === 0) return null;
    return new Set([...(base ?? []), ...forced]);
  }

  /** 运行入口（#784）：统一管理全局中止信号的生命周期 */
  async run(): Promise<PipelineResult> {
    // 1301：按 runId 注册，仅持有者可清，避免与图片小说等另一方互相覆盖/清除。
    const runId = `pipeline_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      return await this.runInner(runId);
    } finally {
      // 清除信号：避免「停止过的运行」把之后独立发起的请求（单素材重生成等）也当成已中止
      unregisterRunAbort(runId, this.abortController.signal);
    }
  }

  private async runInner(runId?: string): Promise<PipelineResult> {
    const { input } = this;
    // #784：把本次运行的中止信号挂到 API 层——「停止」可立即中断在途请求（Tauri 侧经 cancel_http_request）
    if (this.abortController.signal.aborted) this.abortController = new AbortController();
    if (runId) registerRunAbort(runId, this.abortController.signal);
    else setActiveAbortSignal(this.abortController.signal);
    this.cacheRoot = `${input.outputDir}/.novel2vn/cache`;
    const runStart = logger.time("pipeline", "管线整体运行");
    // 文本/视觉请求限流跟随各 API 自己的并发配置（各 API 互不影响）
    if (input.llm) setLlmConcurrency(input.llm, concurrencyFor(input.llm, "llm"));
    if (input.vision) setLlmConcurrency(input.vision, concurrencyFor(input.vision, "vision"));
    const stages = new Set<StageKey>(input.stages ?? (STAGE_ORDER as StageKey[]));
    if (stages.has("image") && input.options.useImage) assertVisualBibleApprovalStatus(input.visualBible);
    logger.info("pipeline", "开始运行", {
      demo: !input.llm?.apiKey,
      outputDir: input.outputDir,
      chapterCount: input.novel.chapters.length,
      stages: Array.from(stages),
      forceStages: input.forceStages,
      hasFeedback: Object.keys(this.feedback).length > 0,
      options: {
        useImage: input.options.useImage,
        useTts: input.options.useTts,
        useBgm: input.options.useBgm,
        figureEmotions: input.options.figureEmotions,
        skipCache: input.options.skipCache,
        scriptStyle: input.options.scriptStyle,
        rerunChapters: input.options.rerunChapters,
      },
    });
    await tauri.mkdirAll(this.cacheRoot);
    const cacheDir = cacheDirFor(this.cacheRoot, "");

    const log = input.log;
    const onUsage = (pt: number, ct: number) => {
      this.cost.llmTokens += pt + ct;
      this.cost.llmCostYuan += (pt / 1e6) * DEFAULT_PRICES.llmInYuanPer1m + (ct / 1e6) * DEFAULT_PRICES.llmOutYuanPer1m;
    };
    this.onUsageCb = onUsage;

    // 骨架小说（正文是「分章缓存缺失」占位串）绝不允许进入生成：
    // 旧实现没有任何判定，占位正文会被当真原文送去 AI 分章/提取/剧本（真实计费），
    // 并把 split.json 整份覆写成占位串——而它往往是原文正文的最后一处副本。
    // 逐章重跑/单素材重生成不走本入口（它们不依赖原文），故此处拦截不削弱「继续未完成部分」的能力。
    if (isSkeletonNovel(input.novel)) {
      throw new Error(SKELETON_NOVEL_MESSAGE);
    }
    const demo = !input.llm?.apiKey;
    if (demo && stages.has("extract")) {
      log({
        step: "提取",
        message: "未配置文本 LLM API，使用演示模式（内置示例小说的角色/场景/物品卡）",
        level: "warn",
        at: Date.now(),
      });
    }

    /* ==================== ① 分章（可选，把未切章的全文交给 AI 分章） ==================== */
    let workingChapters = input.novel.chapters;
    if (stages.has("split")) {
      const appendTail = input.append?.tailText?.trim() ? input.append.tailText : "";
      workingChapters = appendTail && input.append
        ? await this.runAppendSplit(input.append.baseFullText, appendTail)
        : await this.runSplit();
      log({
        step: "分章",
        message: `分章完成：共 ${workingChapters.length} 章`,
        level: "success",
        at: Date.now(),
      });
    } else if (input.append?.tailText?.trim()) {
      throw new Error(t("增量追加必须勾选「分章」阶段（新增部分需要分章），已中止（旧章节未动）"));
    } else if (!input.novel.chapters.length || (input.novel.chapters.length === 1 && input.novel.chapters[0].text === input.novel.fullText)) {
      // 未勾选分章，且导入时是未切章状态（单章=全文）→ 需要从缓存恢复 AI 分章结果
      const cachedSplit = await this.loadSplitChapters();
      if (cachedSplit) {
        workingChapters = cachedSplit.chapters;
        this.lastSplitMethod = cachedSplit.method;
        this.lastSplitDiscarded = cachedSplit.discarded;
        log({ step: "分章", message: `[缓存] 复用已分章结果（${cachedSplit.chapters.length} 章）`, level: "info", at: Date.now() });
      }
    } else if (this.lastSplitMethod === undefined) {
      // 导入时已切章：用缓存元数据恢复真实来源（AI/回退/旧版）；无缓存即导入规则切分
      try {
        const meta = await this.readSplitMeta();
        if (meta) {
          this.lastSplitMethod = meta.method;
          this.lastSplitDiscarded = meta.discarded;
        } else {
          this.lastSplitMethod = "import";
        }
      } catch {
        this.lastSplitMethod = "import";
      }
    }

    /* ==================== ② 翻译（可选，先翻译再提取） ==================== */
    const lang = (this.options.language ?? "").trim();
    const canTranslate = !!input.llm && !!lang;
    if (stages.has("translate")) {
      if (canTranslate) {
        log({ step: "翻译", message: `开始把小说翻译为「${languageName(lang)}」…`, level: "info", at: Date.now() });
        workingChapters = await this.runTranslation(workingChapters, lang);
      } else if (lang) {
        log({ step: "翻译", message: "已设置目标语言但未配置文本 LLM，无法翻译，将使用原文生成", level: "warn", at: Date.now() });
      } else {
        log({ step: "翻译", message: "未设置目标语言，使用原文生成", level: "info", at: Date.now() });
      }
    } else if (canTranslate) {
      const restored = await this.loadTranslation(workingChapters, lang);
      if (restored) {
        workingChapters = restored.chapters;
        log({
          step: "翻译",
          message: `[缓存] 复用已翻译章节（${languageName(lang)}）：${restored.hits}/${restored.chapters.length} 章命中`,
          level: "info",
          at: Date.now(),
        });
        if (restored.missing > 0) {
          // 部分命中会静默把未命中章节的原文混进译文流程（下游提取/剧本中英混杂），必须显式提示
          log({
            step: "翻译",
            message: `注意：另有 ${restored.missing} 章没有译文缓存，将直接把原文混入生成（${languageName(lang)} 项目会中英混杂）；建议补跑翻译阶段后再继续`,
            level: "warn",
            at: Date.now(),
          });
        }
      } else {
        log({ step: "翻译", message: "未勾选翻译阶段且无已翻译缓存，将使用原文", level: "warn", at: Date.now() });
      }
    }
    const workingNovel: NovelDoc = {
      ...input.novel,
      fullText: workingChapters.map((c) => c.text).join("\n\n"),
      chapters: workingChapters,
    };
    this.checkAbort();

    /* ==================== ② 提取 ==================== */
    let cards: ExtractionResult | undefined = input.cards;
    if (stages.has("extract")) {
      log({ step: "提取", message: "开始提取角色/场景/物品卡…", level: "info", at: Date.now() });
      const cachePrefix = demo ? "cards_demo" : "cards";
      const cardsCache = `${input.outputDir}/.novel2vn/${cachePrefix}.json`;
      const extractFeedback = this.feedback.extract;
      const forceExtract = input.forceStages?.includes("extract");
      // 小说指纹：源文件路径 + 各章正文拼接哈希（分隔符不敏感；不含章节标题；
      // 重分章只改切分点时指纹不变，不会误删图片/配音缓存）
      const novelFp = `${input.novel.sourcePath}:${novelBodyFingerprint(workingChapters.map((c) => c.text))}`;
      // 记录到实例字段：剧本阶段写回卡片时要原样带上它（novelFp 的块级作用域到此为止，
      // 旧实现因此只能在剧本阶段重新读盘取指纹——那条路径同样会丢）。
      this.novelFp = novelFp;
      // #FP：算出来就**立刻写进内存卡片对象**，而不是只在序列化时拼一下。
      // 旧实现只在两处 writeTextFile 里 `{...cards, _novelFp: novelFp}`，内存 cards 始终没有该字段；
      // 而组装阶段（project.ts 的 assembleProject）会把**内存 cards** 整份覆写 cards.json，
      // 于是刚生成的指纹被抹掉 → 下一次运行读回 cards.json 判 `undefined !== novelFp` →
      // 打印「检测到小说内容变化…正在重新提取」→ 整本重新提取（LLM 付费），
      // 且 invalidateAfterCardsChange 按新旧 imagePrompt 差分把立绘/三视图移入回收站重画（图像付费），
      // 且每轮组装再抹一次 → 永不收敛。
      // 写进内存对象后，所有写盘路径（提取写盘、剧本使用情况写回、组装覆写）自然保留该字段。
      setCardsNovelFp(cards, novelFp);
      const appendTail = input.append?.tailText?.trim() ? input.append.tailText : "";
      if (appendTail) {
        // 纯追加提取：老卡片为底，只对新增文本提取后合并；老剧本/老图一个不动，不做任何失效清理
        const oldCards = (await this.readCachedJson<ExtractionResult>(cardsCache)) ?? undefined;
        if (!oldCards) throw new Error("项目还没有卡片缓存，无法追加：请先全量生成一次，再追加新章节");
        log({ step: "提取", message: `增量追加：保留旧卡片（${oldCards.characters.length} 角色），只对新增约 ${appendTail.trim().length} 字提取…`, level: "info", at: Date.now() });
        let tailText = appendTail.replace(/\r/g, "").trim();
        // B07：追加+翻译时旧卡来自译文，新卡若从原文提取会新旧语言混杂。与全量流程同源：
        // 按分章时记录的新章原文逐章取译文（翻译阶段已写好的缓存直接命中，0 计费）。
        const appendLang = (this.options.language ?? "").trim();
        if (canTranslate && appendLang) {
          tailText = await this.appendTailForExtract(tailText, appendLang);
        }
        const title = this.titleFor();
        try {
          const useAgent = !!this.options.extractAgent;
          const runTailExtract = (): Promise<ExtractionResult> =>
            useAgent
              ? extractFromNovelAgent(input.llm!, tailText, title, {
                  onUsage,
                  isAborted: () => this.aborted,
                  log: (message, level = "info") => log({ step: "提取", message, level, at: Date.now() }),
                  chunkChars: this.options.extractChunkChars,
                  voiceLib: voiceLibraryFor(input.tts),
                })
              : extractFromNovelChunked(input.llm!, tailText, title, {
                  onUsage,
                  isAborted: () => this.aborted,
                  log: (message, level = "info") => log({ step: "提取", message, level, at: Date.now() }),
                  chunkChars: this.options.extractChunkChars,
                  voiceLib: voiceLibraryFor(input.tts),
                });
          const fresh = demo
            ? demoExtract(tailText, title)
            : await withTextRetry(runTailExtract, {
                isAborted: () => this.aborted,
                onRetry: (attempt, delay, e) =>
                  log({
                    step: "提取",
                    message: `增量提取失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
                    level: "warn",
                    at: Date.now(),
                  }),
              });
          const { merged, addedCharacters, addedScenes, addedItems } = mergeAppendedCards(oldCards, fresh);
          cards = merged;
        // 指纹已由 setCardsNovelFp 挂在内存卡片上（此处再显式设一次：mergeAppendedCards 可能换对象）
        setCardsNovelFp(cards, novelFp);
        await tauri.writeTextFile(cardsCache, JSON.stringify(cards, null, 2));
        // 提取成功也登记销账：否则历史 extract 失败项会永久留在 failed.json（成功不销账→徽标只增不减）
        this.succeededTaskIds.add("extract");
          log({
            step: "提取",
            message: `增量提取完成：新增角色 ${addedCharacters.length}${addedCharacters.length ? `（${addedCharacters.slice(0, 5).join("、")}${addedCharacters.length > 5 ? "…" : ""}）` : ""}、场景 ${addedScenes}、物品 ${addedItems}；旧卡片与全部旧素材保留`,
            level: "success",
            at: Date.now(),
          });
        } catch (e) {
          this.recordFailure({ id: "extract-append", kind: "llm", step: "提取", message: errMsg(e), at: Date.now() });
          throw e;
        }
      } else if (!cards && !this.options.skipCache && !extractFeedback && !forceExtract) {
        cards = (await this.readCachedJson<ExtractionResult>(cardsCache)) ?? undefined;
        if (cards && (cards as { _novelFp?: string })._novelFp !== novelFp) {
          // 分级失效（不再删除整个 cacheRoot）：
          // 旧实现此处删掉图片/配音/剧本全部文件，重分章等场景下造成全书重生成。
          // 现在仅作废卡片、走重提；重提后由 invalidateAfterCardsChange 只清剧本缓存+人物/物品图，
          // 背景/CG/配音文件保留，残留映射由管线剪枝与一键清理收尾。
          log({
            step: "提取",
            message: "检测到小说内容变化（或更换了小说），旧卡片缓存已作废，正在重新提取（背景/CG/配音文件予以保留，过期映射稍后自动剪枝）…",
            level: "warn",
            at: Date.now(),
          });
          cards = undefined;
        }
      }
      if (!cards) {
        try {
          const useAgent = !!this.options.extractAgent;
          const extractLog = (message: string, level: "info" | "warn" | "success" | "error" = "info") =>
            log({ step: "提取", message, level, at: Date.now() });
          const runExtract = (): Promise<ExtractionResult> =>
            useAgent
              ? extractFromNovelAgent(input.llm!, workingNovel.fullText, this.titleFor(), {
                  onUsage,
                  isAborted: () => this.aborted,
                  feedback: extractFeedback,
                  log: extractLog,
                  chunkChars: this.options.extractChunkChars,
                  voiceLib: voiceLibraryFor(input.tts),
                })
              // 经典模式也分段全书扫描：旧单次截断只看前文，长篇后半人物永远提不出来
              : extractFromNovelChunked(input.llm!, workingNovel.fullText, this.titleFor(), {
                  onUsage,
                  feedback: extractFeedback,
                  isAborted: () => this.aborted,
                  log: extractLog,
                  chunkChars: this.options.extractChunkChars,
                  voiceLib: voiceLibraryFor(input.tts),
                });
          cards = demo
            ? demoExtract(workingNovel.fullText, this.titleFor())
            : await withTextRetry(runExtract, {
                isAborted: () => this.aborted,
                onRetry: (attempt, delay, e) =>
                  log({
                    step: "提取",
                    message: `提取失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
                    level: "warn",
                    at: Date.now(),
                  }),
              });
        } catch (e) {
          this.recordFailure({
            id: "extract",
            kind: "llm",
            step: "提取",
            message: errMsg(e),
            at: Date.now(),
          });
          throw e;
        }
        const prevCards = (await this.readCachedJson<ExtractionResult>(cardsCache)) ?? undefined;
        if (!demo && prevCards) {
          // id 对齐：同名角色/同地点场景/同名物品沿用老 id（视觉守门/人物图/背景图不因重提换 id 全废），粘性字段保留
          const { aligned, adopted, adoptedScenes, adoptedItems } = alignExtractedIds(prevCards, cards);
          if (adopted + adoptedScenes + adoptedItems > 0) {
            cards = aligned;
            log({
              step: "提取",
              message: `卡片 id 已对齐：角色 ${adopted} / 场景 ${adoptedScenes} / 物品 ${adoptedItems} 沿用原 id 与音色/参考图（视觉守门、人物图与背景图不受影响）`,
              level: "info",
              at: Date.now(),
            });
          }
          // 退化熔断：新卡片不足老卡片半数视为提取失败，不覆盖（多因 Agent 早退/截断）
          if (isExtractDegraded(prevCards.characters.length, cards.characters.length)) {
            const msg = `本次提取仅得到 ${cards.characters.length} 个角色（原有 ${prevCards.characters.length} 个，不足半数），已中止并保留旧卡片：请检查原文后重试提取。如确认原文已删减，请删除 .novel2vn/cards.json 后重提`;
            this.recordFailure({ id: "extract", kind: "llm", step: "提取", message: msg, at: Date.now() });
            throw new Error(msg);
          }
        }
        // 指纹挂在内存卡片上（组装阶段会整份覆写 cards.json，见 setCardsNovelFp 注释）
        setCardsNovelFp(cards, novelFp);
        await tauri.writeTextFile(cardsCache, JSON.stringify(cards, null, 2));
        // 新提取（指纹失配/意见/强制/首跑）后分级失效下游：有新旧卡片时只清被删/外貌变化者的图，
        // 剧本缓存保留（与卡片编辑页同策略）；无旧卡片时沿用全量清理。首跑时目录为空，调用无害。
        {
          const cleared = await this.invalidateAfterCardsChange(prevCards, cards);
          if (cleared.script > 0 || cleared.images > 0) {
            this.log(`重新提取完成，已使 ${cleared.script} 个剧本缓存 / ${cleared.images} 个立绘物品图缓存失效，后续阶段将使用新卡片`, "success", "提取");
          }
        }
        log({
          step: "提取",
          message: `提取完成：${cards.characters.length} 角色 / ${cards.scenes.length} 场景 / ${cards.items.length} 物品`,
          level: "success",
          at: Date.now(),
        });
      } else {
        log({ step: "提取", message: "[缓存] 复用角色/场景/物品卡", level: "info", at: Date.now() });
      }
      logger.info("pipeline", "提取阶段完成", {
        fromCache: !!cards && (cards as { _novelFp?: string })._novelFp !== undefined,
        characters: cards!.characters.length,
        scenes: cards!.scenes.length,
        items: cards!.items.length,
      });
    } else {
      cards = cards ?? (await this.loadCards()) ?? undefined;
      if (cards) {
        log({ step: "提取", message: "[缓存] 复用角色/场景/物品卡", level: "info", at: Date.now() });
      } else {
        throw new Error(t("未勾选「提取」阶段且无卡片缓存，请先勾选提取或加载已有项目"));
      }
    }
    // 卡片指纹进入剧本缓存键：卡片 id/名称变化时旧剧本自动失效（避免渲染人名退化成内部 id）
    this.refreshCardsFp(cards);
    this.checkAbort();

    /* ==================== ③ 分章剧本 ==================== */
    const chapters: ChapterScript[] = [];
    if (stages.has("script")) {
      const activeChapters = workingChapters.filter((c) => c.enabled !== false);
      // 注意：activeChapterIndexes 在剧本收集完成后统一赋值（见下），此处不提前记录，
      // 否则缺缓存被跳过的章节会导致 novelIdx→pos 错位、分章节过滤打到错误的章
      const scriptForce = input.forceStages?.includes("script");
      // 分部分强制：全量开关（rerunChaptersForce）与「只重写这几章剧本」（forceScriptChapters）同口径
      const forceScriptSet = new Set([
        ...(this.options.rerunChaptersForce ?? []),
        ...(this.options.forceScriptChapters ?? []),
      ]);
      // 纯追加模式：只跑新章（无视 rerunChapters，避免把旧章卷进来重写）
      const rerunSet = new Set(
        this.appendedIndexes.length
          ? [...this.appendedIndexes, ...Object.keys(this.feedback.script ?? {}).map(Number)]
          : scriptForce
            ? activeChapters.map((c) => c.index)
            : [...(this.options.rerunChapters ?? activeChapters.map((c) => c.index)), ...forceScriptSet],
      );
      if (this.appendedIndexes.length) {
        log({ step: "剧本", message: `增量追加：只生成新增的 ${this.appendedIndexes.length} 章剧本，其余 ${activeChapters.length - this.appendedIndexes.length} 章复用缓存`, level: "info", at: Date.now() });
      }
      const feedbackSet = new Set(Object.keys(this.feedback.script ?? {}).map(Number));
      {
        // 越界保护：勾选的章节不在当前分章中（多因分章变化后按旧编号勾选）→ 忽略并明示，
        // 否则静默跑错章节（表现即"分章节没有效果"）
        const workingIdx = new Set(activeChapters.map((c) => c.index));
        const oor = [...rerunSet].filter((i) => !workingIdx.has(i));
        if (oor.length) {
          log({
            step: "剧本",
            message: `勾选的第 ${oor.map((i) => i + 1).join("、")} 章不在当前分章（共 ${activeChapters.length} 章）中，已忽略；分章变化后请按当前章节重新勾选`,
            level: "warn",
            at: Date.now(),
          });
        }
      }
      // scriptChapter 的文风入参（去空白后传；空串按「未设置」处理）
      const style = (this.options.scriptStyle ?? "").trim();
      // 缓存键必须与读取侧完全一致：读取走 this.scriptStyleFrag()（含 cardsFp），
      // 此前这里手工重算且漏掉 cardsFp，导致剧本阶段写 A 文件、非剧本阶段（组装 /
      // loadDisabledScriptsForPrune）按 B 文件找，永久 100% miss：
      //   - 只跑 assemble 阶段 → 命中 0 章并抛「未找到与当前小说匹配的剧本缓存」；
      //   - 停用章保护 → loadDisabledScriptsForPrune 恒返回 []，pruneAssetRefs
      //     照删停用章的 bg/cg/vocal 映射，正是该注释声称要防的回归。
      // scriptFingerprint 内部已 trim，scriptStyleFrag 覆盖 style/compressNarration/cardsFp。
      const styleFrag = this.scriptStyleFrag();
      // 先清理与当前章节失配的过期剧本缓存（重分章/重翻译/改标题正文/换文风后残留），
      // 避免旧剧本混入本次结果；旧版无指纹文件保留（加载时兼容并提示重跑）
      const prunedScripts = await this.pruneStaleScriptCache(workingChapters, styleFrag, demo);
      if (prunedScripts > 0) {
        log({
          step: "剧本",
          message: `已清理 ${prunedScripts} 个过期剧本缓存（章节内容变化后残留），缺失章节将在本阶段按规则补生成`,
          level: "info",
          at: Date.now(),
        });
      }
      let scriptTotal = activeChapters.length;
      let scriptDone = 0;
      const emitScriptProgress = (title: string): void => {
        scriptDone++;
        log({
          step: "剧本",
          message: `进度 ${scriptDone}/${scriptTotal}：${title}`,
          level: "info",
          at: Date.now(),
          progress: { done: scriptDone, total: scriptTotal, label: title },
        });
      };
      // 逐章剧本并发生成：并发数来自文本 API 配置（各自独立）。
      // 文本请求体可达 2 万+ 字符，实际同时发出的请求数由该 API 的请求级限流器兜底
      // （setLlmConcurrency，见 openaiCompatible.ts），避免并发过大打爆网关。
      const scriptConcurrency = concurrencyFor(input.llm, "llm");
      const scriptResults: (ChapterScript | null)[] = new Array(activeChapters.length);
      // 部分重跑（单章/失败重试/带意见）时：未选中的章节先静默复用缓存，不占进度名额、不打逐章日志；
      // 全量运行时保持原行为（逐章日志，便于观察整体进度）
      const partialRun = feedbackSet.size > 0 || rerunSet.size < activeChapters.length;
      const pendingPos: number[] = [];
      if (partialRun) {
        let reused = 0;
        for (let pos = 0; pos < activeChapters.length; pos++) {
          const chapter = activeChapters[pos];
          if (!rerunSet.has(chapter.index) && !feedbackSet.has(chapter.index)) {
            // 1304/1305：命中走同一 post-load 路径（校验 + 后处理 + 成功登记），
            // 否则 videoPoints 关闭也泄漏、scene-id 未去重、failed.json 旧条目不清。
            const hit = await this.readCachedScript(
              scriptCacheFileName(cacheDir, demo, chapter.index, chapter.title, chapter.text || "", styleFrag),
            );
            if (hit) {
              this.applyVideoOptions(hit);
              ensureUniqueSceneIds(hit);
              this.succeededTaskIds.add(`chapter_${chapter.index + 1}`);
              await this.verifyAndPersistScript(chapter, hit, cards!.characters, demo, styleFrag).catch((e) => {
                logger.warn("pipeline", `第 ${chapter.index + 1} 章核对报告补算失败（不阻断）`, {
                  error: errMsg(e).slice(0, 200),
                });
              });
              scriptResults[pos] = hit;
              reused++;
              continue;
            }
            // 无缓存/结构非法：留给 worker（走原 warn 跳过逻辑，组装保护会兜底）
          }
          pendingPos.push(pos);
        }
        scriptTotal = pendingPos.length;
        if (reused > 0) {
          log({
            step: "剧本",
            message: `缓存静默复用 ${reused} 章（本次只动目标章节，其余未动、0 计费）`,
            level: "info",
            at: Date.now(),
          });
        }
      } else {
        for (let pos = 0; pos < activeChapters.length; pos++) pendingPos.push(pos);
      }
      let scriptIdx = 0;
      // 分段进度上报（P1）：长章节分 N 段逐段生成时，每段开始/完成都带 scriptPart 事件，
      // 页面据此显示「第 k/N 段」（存量 liveProgress 章节级进度条不受影响，各管各的）。
      const reportScriptPart = (chapter: { index: number; title: string }) =>
        ({ part, total, phase, elapsedMs, cached }: { part: number; total: number; phase: "start" | "done"; elapsedMs: number; cached?: boolean }): void => {
          if (total <= 1) return;
          const scriptPart = { chapter: chapter.index, part, total };
          if (phase === "start") {
            if (part === 1) {
              log({
                step: "剧本",
                message: `第 ${chapter.index + 1} 章较长，将分 ${total} 部分逐段生成（请稍候，每部分约 1–3 分钟）…`,
                level: "info",
                at: Date.now(),
                scriptPart,
              });
            } else {
              log({
                step: "剧本",
                message: `第 ${chapter.index + 1} 章第 ${part}/${total} 部分开始生成…`,
                level: "info",
                at: Date.now(),
                scriptPart,
              });
            }
          } else {
            log({
              step: "剧本",
              message: `第 ${chapter.index + 1} 章第 ${part}/${total} 部分完成${cached ? "（命中缓存）" : ""}（${Math.round(elapsedMs / 1000)}s）`,
              level: "info",
              at: Date.now(),
              scriptPart,
            });
          }
        };
      const scriptWorker = async (): Promise<void> => {
        while (scriptIdx < pendingPos.length) {
          const pos = pendingPos[scriptIdx++];
          const chapter = activeChapters[pos];
          this.checkAbort();
          // 缓存键含标题+正文指纹：正文修改即换键，避免旧剧本残留复用；旧无指纹文件加载时兼容判断
          const cacheFile = scriptCacheFileName(cacheDir, demo, chapter.index, chapter.title, chapter.text || "", styleFrag);
          const hasFeedback = feedbackSet.has(chapter.index);
          const selected = rerunSet.has(chapter.index);
          // 单章强制（章节盘/剧本页「全量」开关）：跳过缓存直接重写，不需要填意见
          const chapterForce = forceScriptSet.has(chapter.index);
          let script: ChapterScript | null = null;
          if (!selected && !hasFeedback) {
            script = await this.readCachedScript(cacheFile);
            if (script) {
              log({ step: "剧本", message: `[缓存] 第 ${chapter.index + 1} 章（未勾选重跑，复用）：${chapter.title}`, level: "info", at: Date.now() });
              // 复用也保证核对报告存在（旧版本跑出的剧本可能没有）：有则复用，无则补算落盘
              await this.verifyAndPersistScript(chapter, script, cards!.characters, demo, styleFrag).catch((e) => {
                // 1311：此前 catch 空（连 warn 都无），保真缺失无从查。带章号 warn。
                logger.warn("pipeline", `第 ${chapter.index + 1} 章核对报告补算失败（不阻断）`, {
                  error: errMsg(e).slice(0, 200),
                });
              });
              this.succeededTaskIds.add(`chapter_${chapter.index + 1}`);
            } else {
              log({
                step: "剧本",
                message: `第 ${chapter.index + 1} 章未勾选重跑且无缓存，跳过：${chapter.title}`,
                level: "warn",
                at: Date.now(),
              });
              this.skippedScriptChapters.push(`第 ${chapter.index + 1} 章 ${chapter.title}`);
              continue;
            }
          } else {
            if (!this.options.skipCache && !hasFeedback && !chapterForce && !scriptForce) {
              script = await this.readCachedScript(cacheFile);
            }
            if (!script) {
              log({
                step: "剧本",
                message: `生成第 ${chapter.index + 1} 章剧本：${chapter.title}${hasFeedback ? "（按你的意见重写）" : chapterForce ? "（全量重写）" : ""}（正文约 ${(chapter.text || "").length} 字）`,
                level: "info",
                at: Date.now(),
              });
              try {
                script = demo
                  ? demoScriptAll([chapter], cards!)[0]
                  : await withTextRetry(
                    () => scriptChapter(input.llm!, chapter, cards!, onUsage, {
                      style: style || undefined,
                      compressNarration: this.options.compressNarration,
                      feedback: this.feedback.script?.[chapter.index],
                      onLog: (message) => log({ step: "剧本", message, level: "info", at: Date.now() }),
                      // 分段落盘/断点续跑（P1）：与上方整章 cacheFile 同键，由剧本层自管段文件
                      partCache: { cacheDir, demo, styleFrag },
                      isAborted: () => this.aborted,
                      // 长章节会分 N 部分逐段生成（每部分约 1–3 分钟）：逐段打日志，否则看起来像卡死
                      onPart: reportScriptPart(chapter),
                    }),
                    {
                      isAborted: () => this.aborted,
                      onRetry: (attempt, delay, e) =>
                        log({
                          step: "剧本",
                          message: `第 ${chapter.index + 1} 章剧本生成失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
                          level: "warn",
                          at: Date.now(),
                        }),
                    },
                  );
              } catch (e) {
                this.recordFailure({
                  id: `chapter_${chapter.index + 1}`,
                  kind: "script",
                  step: "剧本",
                  message: `第 ${chapter.index + 1} 章：${errMsg(e)}`,
                  at: Date.now(),
                });
                // 失败也必须计入「缺剧本」名单：否则组装保护（requireFullScriptCoverage）看不到它，
                // 单章重写失败后同一次运行的组装会按内存章节重写游戏目录，把这一章的旧场景删掉。
                this.skippedScriptChapters.push(`第 ${chapter.index + 1} 章 ${chapter.title}`);
                log({
                  step: "剧本",
                  message: `第 ${chapter.index + 1} 章剧本失败（已跳过，可在「失败项」定位重试；其余章节继续生成）：${errMsg(e).slice(0, 100)}`,
                  level: "error",
                  at: Date.now(),
                  taskId: `chapter_${chapter.index + 1}`,
                  taskKind: "script",
                });
                continue;
              }
              if (!script) {
                this.recordFailure({
                  id: `chapter_${chapter.index + 1}`,
                  kind: "script",
                  step: "剧本",
                  message: `第 ${chapter.index + 1} 章：剧本结果为空`,
                  at: Date.now(),
                });
                this.skippedScriptChapters.push(`第 ${chapter.index + 1} 章 ${chapter.title}`);
                continue;
              }
              await tauri.writeTextFile(cacheFile, JSON.stringify(script, null, 2));
              // 剧本成功写盘即登记销账：失败→重跑成功的章节从 failed.json 收敛
              this.succeededTaskIds.add(`chapter_${chapter.index + 1}`);
              // 保真自检：核对刚生成的剧本并落盘核对报告（剧本页「保真核对」可逐条接受/删除/忽略）；
              // 覆盖率过低（<85%）且无用户意见时自动重写一次补足遗漏（最多 1 次）
              const reportVerify = (vr: ScriptVerifyResult): void => {
                const pct = Math.round(vr.keptRatio * 100);
                const suspectSpeakers = vr.speakerIssues.filter((i) => i.reason !== "not-in-source").length;
                if (vr.originalQuoteCount >= 5 && (vr.keptRatio < 0.9 || vr.notFoundCount > 0 || suspectSpeakers > 0)) {
                  log({
                    step: "剧本",
                    message: `第 ${chapter.index + 1} 章保真告警：原文 ${vr.originalQuoteCount} 处引语→剧本 ${vr.dialogueCount} 句对话（${pct}%），${vr.notFoundCount} 句原文无出处，${suspectSpeakers} 处说话人存疑（可在剧本页「保真核对」逐条接受/删除/忽略）`,
                    level: "warn",
                    at: Date.now(),
                  });
                  for (const iss of vr.speakerIssues.slice(0, 5)) {
                    log({ step: "剧本", message: `存疑：场景${iss.sceneIndex + 1}#${iss.lineIndex + 1}「${iss.text}」——${iss.detail}`, level: "warn", at: Date.now() });
                  }
                  if (vr.speakerIssues.length > 5) {
                    log({ step: "剧本", message: `……还有 ${vr.speakerIssues.length - 5} 处存疑未列出`, level: "warn", at: Date.now() });
                  }
                } else {
                  log({
                    step: "剧本",
                    message: `第 ${chapter.index + 1} 章保真自检通过：原文 ${vr.originalQuoteCount} 处引语→剧本 ${vr.dialogueCount} 句对话（${pct}%）`,
                    level: "info",
                    at: Date.now(),
                  });
                }
              };
              try {
                let vr = await this.verifyAndPersistScript(chapter, script, cards!.characters, demo, styleFrag, true);
                // 保真触发（#794）：引语覆盖率不足，或——未开启压缩旁白时——段落覆盖率不足。
                // 后者让「对话全保但旁白/描写被删光」也能被发现并重写。
                const quoteWeak = vr.originalQuoteCount >= 5 && vr.keptRatio < SCRIPT_MIN_KEPT_RATIO;
                const narrationWeak = !this.options.compressNarration
                  && vr.paragraphCount >= 5
                  && vr.narrationRatio < SCRIPT_MIN_NARRATION_RATIO;
                if (!demo && !hasFeedback && !chapterForce && (quoteWeak || narrationWeak)) {
                  log({
                    step: "剧本",
                    message: `第 ${chapter.index + 1} 章保真不足（引语覆盖 ${Math.round(vr.keptRatio * 100)}%、段落覆盖 ${Math.round(vr.narrationRatio * 100)}%），自动重写一次补足遗漏内容…`,
                    level: "warn",
                    at: Date.now(),
                  });
                  try {
                    script = await withTextRetry(
                      () => scriptChapter(input.llm!, chapter, cards!, onUsage, {
                        style: style || undefined,
                        compressNarration: this.options.compressNarration,
                        onLog: (message) => log({ step: "剧本", message, level: "info", at: Date.now() }),
                        feedback: `保真复核未通过：上一版引语覆盖率 ${Math.round(vr.keptRatio * 100)}%、段落覆盖率 ${Math.round(vr.narrationRatio * 100)}%。请逐段核对原文，把遗漏的对话与关键旁白/心理/环境描写全部补全（每个自然段至少一条 line），不要新增原文没有的台词，不要张冠李戴说话人。`,
                        // 保真重写带意见：段 rest 自动换键，上一版的段文件会被清理后重跑，也支持断点续跑
                        partCache: { cacheDir, demo, styleFrag },
                        isAborted: () => this.aborted,
                        onPart: reportScriptPart(chapter),
                      }),
                      {
                        isAborted: () => this.aborted,
                        onRetry: (attempt, delay, e) =>
                          log({
                            step: "剧本",
                            message: `第 ${chapter.index + 1} 章自动重写失败，${delay / 1000}s 后重试（第 ${attempt} 次）：${errMsg(e).slice(0, 100)}`,
                            level: "warn",
                            at: Date.now(),
                          }),
                      },
                    );
              await tauri.writeTextFile(cacheFile, JSON.stringify(script, null, 2));
              this.succeededTaskIds.add(`chapter_${chapter.index + 1}`);
                    vr = await this.verifyAndPersistScript(chapter, script, cards!.characters, demo, styleFrag, true);
                  } catch (e) {
                    log({ step: "剧本", message: `第 ${chapter.index + 1} 章自动重写失败，保留上一版（可在剧本页手动处理）：${errMsg(e).slice(0, 100)}`, level: "warn", at: Date.now() });
                  }
                }
                reportVerify(vr);
              } catch (e) {
                // 1311：此前 catch 空（连 warn 都无），保真缺失无从查。带章号 warn，不阻断。
                logger.warn("pipeline", `第 ${chapter.index + 1} 章保真自检失败（已跳过，不阻断生成）`, {
                  error: errMsg(e).slice(0, 200),
                });
              }
                } else {
              log({
                step: "剧本",
                message: `[缓存] 第 ${chapter.index + 1} 章：${chapter.title}`,
                level: "info",
                at: Date.now(),
              });
              await this.verifyAndPersistScript(chapter, script!, cards!.characters, demo, styleFrag).catch((e) => {
                logger.warn("pipeline", `第 ${chapter.index + 1} 章核对报告补算失败（不阻断）`, {
                  error: errMsg(e).slice(0, 200),
                });
              });
            }
          }
          this.applyVideoOptions(script);
          ensureUniqueSceneIds(script);
          scriptResults[pos] = script;
          emitScriptProgress(chapter.title);
          logger.debug("pipeline", `第 ${chapter.index + 1} 章剧本就绪`, {
            title: chapter.title,
            scenes: script.scenes.length,
            lines: script.scenes.reduce((n, s) => n + s.lines.length, 0),
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(scriptConcurrency, activeChapters.length) }, () => scriptWorker()));
      for (const script of scriptResults) if (script) chapters.push(script);
      // 章节映射（必须在重编号前记录）：此时 c.chapter 仍是 novel 原始 index，
      // 按最终 chapters 顺序记录，缺缓存被跳过的章节自然错开，供图像/配音分章节过滤精确定位
      this.activeChapterIndexes = chapters.map((c) => c.chapter);
    } else {
      // 指纹过滤：只接受与当前章节（标题＋正文＋文风）匹配的剧本缓存，
      // 重分章/重导小说/改标题正文后的残留文件会被忽略（不再按字典序误用旧剧本）
      const styleFragElse = this.scriptStyleFrag();
      const demoElse = !input.llm?.apiKey;
      const loaded = await this.loadChaptersFiltered(workingChapters, styleFragElse, demoElse);
      const cachedChapters = loaded.chapters;
      if (cachedChapters.length) {
        // 停用章不进 chapters：assemble-only/纯资产重跑此前完全不看 enabled，会把停用章的剧本写回游戏
        const enabledByIndex = new Map((input.novel.chapters || []).map((c) => [c.index, c.enabled]));
        for (const c of cachedChapters) {
          if (enabledByIndex.size && enabledByIndex.get(c.chapter) === false) continue;
          this.applyVideoOptions(c);
          ensureUniqueSceneIds(c);
          chapters.push(c);
        }
        // 章节映射（重编号前记录，缓存剧本自带的 chapter 即 novel 原始 index）：
        // 纯资产重跑（未跑 script）也能正确做图像/配音分章节过滤
        this.activeChapterIndexes = chapters.map((c) => c.chapter);
        log({ step: "剧本", message: `[缓存] 复用 ${chapters.length} 章剧本`, level: "info", at: Date.now() });
        if (loaded.staleCount > 0) {
          log({
            step: "剧本",
            message: `已忽略 ${loaded.staleCount} 个过期剧本缓存（章节内容变化后残留），下次运行剧本阶段时会自动清理`,
            level: "warn",
            at: Date.now(),
          });
        }
        if (loaded.legacyCount > 0) {
          log({
            step: "剧本",
            message: `发现 ${loaded.legacyCount} 个旧版无指纹剧本缓存（无法判定新旧，已兼容复用；建议重跑一次剧本阶段以纳入保真校验）`,
            level: "warn",
            at: Date.now(),
          });
        }
      } else if (stages.has("split") || stages.has("translate") || stages.has("extract")) {
        // 单一阶段重跑上游（分章/翻译/提取）已使下游剧本缓存失效，本次不联动下游：
        // 允许上游单阶段成功返回，下游需用户手动依次重跑（避免一次点击烧掉整套下游费用）。
        log({
          step: "剧本",
          message: "上游已更新，旧剧本缓存已失效，本次仅重跑上游，下游未联动（需手动依次重跑剧本 → 图像/配音 → 组装）",
          level: "warn",
          at: Date.now(),
        });
      } else if (loaded.rawCount > 0) {
        // 有缓存文件但全部失配：明确告诉用户原因，而不是静默用错或含糊报错
        throw new Error(
          `未找到与当前小说匹配的剧本缓存（现有 ${loaded.rawCount} 个缓存：${loaded.staleCount} 个因章节内容变化已过期` +
            `${loaded.legacyCount ? `，${loaded.legacyCount} 个为旧版无指纹缓存` : ""}）。` +
            "可能原因：重分章 / 重导小说 / 修改标题正文 / 切换翻译语言后未重跑剧本。请先运行「剧本」阶段（勾选剧本后点开始，或点该阶段的重新生成）。",
        );
      } else {
        throw new Error(t("未勾选「剧本」阶段且无剧本缓存，请先勾选剧本或加载已有项目"));
      }
    }
    logger.info("pipeline", "剧本阶段完成", { totalChapters: chapters.length });

    // 章节键映射（根因修复，与下一行的重编号同一处）：把「novel index → 位置 + 去重后 scene.id」
    // 算出来并落盘 .novel2vn/chapter-keys.json。旧实现只在内存里重编号/去重，
    // 于是所有「从磁盘重新算键」的下游（素材页单句重配、章节灯、停用章剪枝保留集）都算错键。
    // 停用章的剧本要一并读回参与统计：它们不在 chapters 里，但它们的映射同样必须落盘——
    // 否则「停用第 5 章 → 重启用 → 只跑组装」时下游拿不到它的真实键。
    // 必须在重编号与去重**之后**统计，得到的才是真实产出键。
    const demoRun = !input.llm?.apiKey;
    const disabledForKeys = await this.loadDisabledScriptsForPrune(workingChapters, demoRun);
    this.chapterKeys = this.buildChapterKeysForRun(workingChapters, chapters, disabledForKeys ?? []);
    if (this.chapterKeys) {
      try {
        await writeChapterKeys(input.outputDir, {
          ...this.chapterKeys,
          at: new Date().toISOString(),
        });
      } catch (e) {
        // 落盘失败不阻断生成：下游退化成旧行为（按磁盘原样算键），只是键可能错位
        logger.warn("pipeline", "章节键映射落盘失败（生成不受影响，素材页/章节灯可能按旧口径算键）", {
          error: errMsg(e).slice(0, 200),
        });
      }
    }

    // 章节重新编号（过滤未启用的章节后）→ 图像/配音/组装使用统一编号，保证素材键一致
    chapters.forEach((c, i) => {
      c.chapter = i;
    });
    // 跨章场景 id 唯一化：LLM 不同章都输出 s1/s2… 时，背景图/配音/BGM 会互相覆盖
    dedupeSceneIdsAcrossChapters(chapters);

    // 剧本实际使用情况写回卡片（#1576）：出图端据此只生成"剧本真的用得上"的表情/服装/动作。
    // 必须写回**卡片**而不是作为构建参数传下去——同一个角色会被 6 条路径分别建任务
    // （主管线/单章跳过判定/章节灯/素材页/重生成/补缺），只要判定依赖"本次传了哪些章节"，
    // 两条路径就会算出不同的文件名清单（#1521 那族 bug：单章永远凑不齐成品、反复计费）。
    // 只在"剧本齐全"时统计：缺章缓存时算出来的使用集合会偏小，写回卡片后会让那几章的
    // 表情/服装/动作被当成"用不上"而不生成（渲染虽有回退，但会白跑一趟）。
    if (cards && chapters.length && this.skippedScriptChapters.length === 0) {
      const usage = attachCharacterImageUsage(cards, chapters);
      if (usage.changed > 0) {
        // 落盘工作副本：重启/切换项目后素材页与重生成路径读的是这份文件，
        // 不落盘就会出现"这次按使用集合出图、下次按全量出图"的来回。
        // _novelFp 必须原样保留：它是"这份卡片对应哪版原文"的判据，丢了会被当成过期缓存重新提取（付费）。
        // 优先用本次运行记下的指纹（this.novelFp），它由 setCardsNovelFp 挂在内存卡片上，
        // 写盘自然带上；这里只做兜底（卡片来自磁盘缓存、本轮没跑提取时 this.novelFp 为空，
        // 此时沿用文件里已有的指纹）。
        const cardsFile = `${input.outputDir}/.novel2vn/${demo ? "cards_demo" : "cards"}.json`;
        const prevFp = (await this.readCachedJson<ExtractionResult & { _novelFp?: string }>(cardsFile))?._novelFp;
        const fpToKeep = this.novelFp || prevFp;
        setCardsNovelFp(cards, fpToKeep);
        try {
          await tauri.writeTextFile(cardsFile, JSON.stringify(cards, null, 2));
        } catch (e) {
          logger.warn("pipeline", "剧本使用情况写回 cards.json 失败（本次运行不受影响，下次可能多生成一些用不上的差分）", {
            error: errMsg(e).slice(0, 200),
          });
        }
        const report = imageUsageReport(cards.characters);
        log({
          step: "剧本",
          message: `已按剧本统计各角色的实际使用：${usage.changed} 个角色的表情/服装/动作使用集合有更新（表情 ${report.emotions[0]}→${report.emotions[1]}、服装 ${report.costumes[0]}→${report.costumes[1]}、动作 ${report.actions[0]}→${report.actions[1]}）；图像阶段将只生成剧本真的用得到的差分`,
          level: "info",
          at: Date.now(),
        });
      }
    }

    // 素材映射始终以磁盘已有内容为基础（合并而非覆盖）：
    // 即使本次勾选 image/voice 且中途失败/中断，也不会把之前已生成的图映射清空
    // （旧实现：未勾选 image/voice 才恢复 → 勾选 image 且部分失败时 persistAssets 用不完整
    //  内容覆盖 assets.json，导致「把前面的图弄没了」）。
    const assets: RenderAssets = { bg: {}, cg: {}, figure: {}, item: {}, vocal: {}, bgm: {} };
    const existingAssets = await this.loadAssetMap();
    if (existingAssets) {
      assets.bg = existingAssets.bg ?? {};
      assets.cg = existingAssets.cg ?? {};
      assets.figure = existingAssets.figure ?? {};
      assets.item = existingAssets.item ?? {};
      assets.vocal = existingAssets.vocal ?? {};
    }

    // 映射自动剪枝（仅当剧本覆盖完整、且本次包含图像/配音阶段时）：
    // 删掉当前剧本不再引用的 bg/cg/vocal 旧条目，解决「重分章后映射总数只增不减」。
    // 两条高压线：
    // ① 图像/配音阶段不在本次运行时绝不剪——否则剪完没人补（如视觉守门分流的准备阶段只跑文本），映射被洗空；
    // ② 单章等不完整上下文（有缺缓存章节）绝不剪，由一键清理在完整上下文里收尾。
    // 剪之前先备份 assets.json（最多保留 3 份），误删可从素材页恢复。
    {
      const activeCount = workingChapters.filter((c) => c.enabled !== false).length;
      const repopulates = stages.has("image") || stages.has("voice");
      if (!repopulates) {
        logger.debug("pipeline", "跳过映射剪枝：本次不含图像/配音阶段（剪完无人补回）", {});
      } else if (existingAssets && chapters.length > 0 && chapters.length >= activeCount && this.skippedScriptChapters.length === 0) {
        // 停用章不进 chapters：剪枝保留集必须补回其缓存剧本，否则停用章 bg/cg/vocal 映射被静默剪除，
        // 重启用后只跑组装即背景/配音缺失。补读失败则跳过本次剪枝（未知即不剪）。
        const disabledScripts = await this.loadDisabledScriptsForPrune(workingChapters, !input.llm?.apiKey);
        if (disabledScripts === null) {
          logger.debug("pipeline", "跳过映射剪枝：停用章缓存读取失败，未知即不剪", {});
        } else {
          // 保留集必须与**映射键同口径**：传本轮章节键映射，让停用章的 scene.id/chapter
          // 对齐到去重后与位置口径（否则跨章共享场景卡时 s3_2 被当过期删掉）。
          const stat = pruneAssetRefs(assets, buildPruneKeepChapters(chapters, disabledScripts, this.chapterKeys));
          const total = stat.bg + stat.cg + stat.vocal;
          if (total > 0 || stat.cgMigrated > 0) {
            // #1516：剪枝是破坏性写，必须先有回滚点。备份失败就整个跳过剪枝——
            // 宁可留着过期引用（素材页可手工清理），也不要删掉唯一一份映射。
            let backupName: string | null = null;
            let backupFailed = false;
            try {
              backupName = await backupAssetMap(input.outputDir);
            } catch (e) {
              backupFailed = true;
              log({
                step: "组装",
                message: `已跳过素材映射剪枝：备份失败，继续剪枝将无法回滚（${errMsg(e).slice(0, 80)}）`,
                level: "warn",
                at: Date.now(),
              });
            }
            if (!backupFailed) {
              await updateAssetMap(input.outputDir, (m) => {
                m.bg = assets.bg;
                m.cg = assets.cg;
                m.vocal = assets.vocal;
              });
              log({
                step: "组装",
                message: `素材映射已剪枝：清理过期引用 ${total} 项（背景 ${stat.bg}、CG ${stat.cg}、配音 ${stat.vocal}）${stat.cgMigrated > 0 ? `，迁移旧版 CG 键 ${stat.cgMigrated} 项` : ""}${backupName ? `（已备份 ${backupName}，误删可从素材页恢复）` : ""}；孤儿文件可用素材页「清理无效素材」删除`,
                level: "info",
                at: Date.now(),
              });
            }
          }
        }
      }
    }

    /* ==================== ④ 图像 ==================== */
    if (stages.has("image")) {
      if (this.options.useImage) {
        // 指纹必须用**原文**（input.novel）：视觉守门的指纹由「启用章节的 index+text」构成，
        // 批准侧（VisualBiblePanel 的批准/刷新、stores/generate 的两处）全部用 projectState.novel
        // 即原文。这里此前传的是翻译后的 workingNovel，于是只要开了目标语言，指纹恒不相等 →
        // 每次跑图像都把用户批准好的守门刷成 stale 并抛错，重新批准也永远对不上（图像永远出不来）。
        const latestBible = await loadVisualBible(input.outputDir);
        if (latestBible.visualBible) input.visualBible = latestBible.visualBible;
        await assertVisualBibleReadyForImages(input.outputDir, input.visualBible, input.novel, cards!.characters);
        if (this.options.imageSelfCheck && !configIsUsable(input.vision, "vision")) {
          throw new Error("图像自检已启用，但图像识别 API 未配置或不可用；请先在 API 配置页完成配置");
        }
        log({ step: "图像", message: "开始处理图像素材…", level: "info", at: Date.now() });
        // #1518：换装三视图锚点属于正式生成的内容。守门草稿只出「一个角色一张三视图」
        // （守门是确认人物形象），锚点在这里——真正要用到时——才按需补建，不再压在批准之前。
        // 缺失锚点时换装立绘本就回退默认装三视图，故补建失败不得阻断正式生成。
        const anchorCfg = input.image;
        if (anchorCfg) try {
          const anchors = await ensureCostumeAnchors(
            input.outputDir,
            cards!.characters,
            anchorCfg,
            undefined,
            (label) => log({ step: "图像", message: `补建换装三视图锚点：${label}`, level: "info", at: Date.now() }),
            () => this.aborted,
          );
          if (anchors.created || anchors.adopted || anchors.failed) {
            const updatedBible = await loadVisualBible(input.outputDir);
            if (updatedBible.visualBible) input.visualBible = updatedBible.visualBible;
            log({
              step: "图像",
              message: `换装三视图锚点补建完成：新建 ${anchors.created} 张${anchors.adopted ? `，免费认领 ${anchors.adopted} 张（上次未落盘的付费产物）` : ""}${anchors.failed ? `，失败 ${anchors.failed} 套（已回退默认装三视图）` : ""}`,
              level: anchors.failed ? "warn" : "info",
              at: Date.now(),
            });
          }
        } catch (e) {
          log({
            step: "图像",
            message: `换装三视图锚点补建失败，换装立绘将回退默认装三视图：${errMsg(e).slice(0, 200)}`,
            level: "warn",
            at: Date.now(),
          });
        }
        const imageFeedback = this.feedback.image;
        // 「跳过缓存（全量重跑）」必须对图像同样生效，否则用户勾选了全量却全部命中旧图（与 UI/日志承诺不符）
        const imageForce = !!imageFeedback || input.forceStages?.includes("image") || this.options.skipCache === true;
        const baseSeed = imageSeedFor(cards!.title || workingNovel.fileName, this.options);
        // 单章节模式：rerunChapters（novel 原始 index）→ chapters 数组位置集合（与配音 scope 同口径）
        // 纯追加模式：只处理新章位置（无视 rerunChapters）
        // 分部分强制：只重画点名章节的背景/CG（rerunChaptersForce 为「全量」开关，同口径并集）
        const imageChapterForce = this.chapterPositions([
          ...(this.options.forceImageChapters ?? []),
          ...(this.options.rerunChaptersForce ?? []),
        ]);
        let imageChapterScope: Set<number> | undefined;
        if (this.appendedIndexes.length) {
          imageChapterScope = this.chapterPositions(this.appendedIndexes);
          log({ step: "图像", message: `增量追加：仅处理新增的 ${imageChapterScope.size} 章背景/CG，其余复用已有映射`, level: "info", at: Date.now() });
        } else {
          const requested = this.requestedChapters(this.options.forceImageChapters);
          if (requested) {
            imageChapterScope = this.chapterPositions(requested);
            log({
              step: "图像",
              message: imageChapterScope.size > 0
                ? `单章节模式：仅处理 ${imageChapterScope.size} 章的背景/CG，其余章节复用已有映射`
                : "未选中任何章节，仅复用已有图像映射",
              level: "info",
              at: Date.now(),
            });
          }
        }
        if (imageChapterForce.size > 0) {
          log({
            step: "图像",
            message: `强制重画第 ${[...imageChapterForce].map((p) => p + 1).join("、")} 章的背景/CG（跳过缓存；人物/物品是项目级资产，不受影响）`,
            level: "info",
            at: Date.now(),
          });
        }
        const { images, failed, generated } = await generateImages(
          input.image,
          chapters,
          cards!,
          input.materials,
          this.cacheRoot,
          input.log,
          // 图像并发封顶 8：即使用户配置 30，也避免同时打爆第三方图片服务触发 429
          Math.min(8, concurrencyFor(input.image, "image")),
          this.options.figureEmotions,
          this.options.imageStyle,
          imageFeedback,
          imageForce,
          // 三视图与动作立绘均由 characterPoses 开关控制（动作图依赖三视图作图生图基准）；
          // figureActions 仅控制渲染侧入场/情绪动画，不影响是否生成动作图
          this.options.characterPoses !== false,
          this.options.characterPoses !== false,
          this.options.imageSelfCheck ? input.vision : undefined,
          baseSeed,
          this.options.styleAnchor !== false,
          () => this.aborted,
          input.visualBible,
          input.vision,
          input.llm,
          this.options.cgPerChapter ?? 0,
          this.options.imageBudgetPerChapter ?? 0,
          imageChapterScope,
          this.options.figureDetail ?? "full",
          imageChapterForce,
          this.options.backgroundsPerLocation ?? 0,
          // #1580 背景复用：与 buildImageTasks/章节灯/清理同口径（见 DEFAULT_BACKGROUND_REUSE 的说明）
          this.options.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE,
        );
        this.failedTasks.push(...failed);
        this.imageHadFailures = this.imageHadFailures || failed.length > 0;
        // 成功产出的图像 id 记入本次成功集（failed.json 收敛用，带用途类别避免 bg/cg 同名互相抵消）；失败时立即增量落盘
        for (const id of Object.keys(images.bg)) this.succeededTaskIds.add(`image:${id}:bg`);
        for (const id of Object.keys(images.cg)) this.succeededTaskIds.add(`image:${id}:cg`);
        for (const id of Object.keys(images.figure)) this.succeededTaskIds.add(`image:${id}:figure`);
        for (const id of Object.keys(images.item)) this.succeededTaskIds.add(`image:${id}:item`);
        if (failed.length) void this.persistFailedTasks();
        // 费用按实际 API 生成数计（缓存复用/用户素材拷贝不计费），不再按映射总数估算
        this.cost.imageCount = generated;
        this.cost.imageCostYuan = this.cost.imageCount * DEFAULT_PRICES.imageYuanEach;
        // 合并而非覆盖：分阶段/中断重跑时保留历史已生成映射
        Object.assign(assets.bg, images.bg);
        Object.assign(assets.cg, images.cg);
        Object.assign(assets.figure, images.figure);
        Object.assign(assets.item, images.item);
        await this.persistAssets(assets);
        this.checkAbort();
        logger.info("pipeline", "图像阶段完成", {
          generated,
          bg: Object.keys(images.bg).length,
          cg: Object.keys(images.cg).length,
          figure: Object.keys(images.figure).length,
          item: Object.keys(images.item).length,
          failed: failed.length,
        });
      } else {
        log({
          step: "图像",
          message: "图像生成已关闭或未配置图像 API，跳过",
          level: "warn",
          at: Date.now(),
        });
      }
    } else {
      log({ step: "图像", message: "未勾选图像阶段，复用已有素材", level: "info", at: Date.now() });
    }

    /* ==================== ⑤ 配音 ==================== */
    if (stages.has("voice")) {
      // 阶段显式包含 voice 即用户主动要求配音（手动重配不依赖 useTts 开关），仅需已配置 TTS API
      if (input.tts?.apiKey) {
        // forceVoiceChapters：只重配点名章节（与 rerunChapters 取并集）；作用域内强制跳过缓存
        const voiceForceSet = new Set(this.options.forceVoiceChapters ?? []);
        // 「跳过缓存（全量重跑）」同样作用于配音：与图像口径一致
        const voiceForce = !!this.feedback.voice || input.forceStages?.includes("voice") || voiceForceSet.size > 0 || this.options.skipCache === true;
        // 分章节生成：rerunChapters（novel 原始 index 集合）→ chapters 数组位置集合。
        // activeChapterIndexes[i] 对应重编号前的 chapters[i]，两侧同一口径。
        let chapterScope: Set<number> | undefined;
        if (this.appendedIndexes.length) {
          // 纯追加模式：只配新章
          const wanted = new Set(this.appendedIndexes);
          chapterScope = new Set(
            this.activeChapterIndexes.map((novelIdx, pos) => (wanted.has(novelIdx) ? pos : -1)).filter((p) => p >= 0),
          );
          log({ step: "配音", message: `增量追加：仅处理新增的 ${chapterScope.size} 章配音`, level: "info", at: Date.now() });
        } else {
          const requested = this.requestedChapters(this.options.forceVoiceChapters);
          if (requested) chapterScope = this.chapterPositions(requested);
        }
        if (chapterScope?.size === 0) {
          log({ step: "配音", message: "未选中任何章节，跳过配音生成", level: "warn", at: Date.now() });
        } else {
          log({ step: "配音", message: "开始生成配音…", level: "info", at: Date.now() });
          const { vocal, failed: voiceFailed, chars: voiceChars } = await generateVoice(input.tts, chapters, cards!.characters, this.cacheRoot, input.log, concurrencyFor(input.tts, "tts"), voiceForce, () => this.aborted, chapterScope);
          this.failedTasks.push(...voiceFailed);
          for (const key of Object.keys(vocal)) this.succeededTaskIds.add(`vocal_${key}`);
          if (voiceFailed.length) void this.persistFailedTasks();
          this.cost.ttsChars = voiceChars;
          this.cost.ttsCostYuan = (this.cost.ttsChars / 1e6) * DEFAULT_PRICES.ttsYuanPer1mChars;
          // 合并而非覆盖：分章节配音重跑时保留历史配音，返回体即全量
          Object.assign(assets.vocal, vocal);
          await this.persistAssets(assets);
          logger.info("pipeline", "配音阶段完成", { vocalCount: Object.keys(vocal).length, chapterScope: chapterScope ? chapterScope.size : "all" });
        }
      } else {
        log({ step: "配音", message: "配音已关闭或未配置 TTS API，跳过", level: "warn", at: Date.now() });
      }
    } else {
      log({ step: "配音", message: "未勾选配音阶段，复用已有配音", level: "info", at: Date.now() });
    }

    this.checkAbort();

    /* ==================== ⑥ 组装 ==================== */
    // 单章节模式保护：已有游戏成品时，若有章节因无缓存/生成失败而缺席则禁止组装，
    // 否则组装会删掉这些章节的旧场景文件导致游戏缩水；全新项目（无 meta）允许渐进式组装。
    // 缺剧本名单优先用脚本阶段记录的；未跑脚本阶段（纯组装 / 图像+组装 的续跑）时按
    // 「启用章节 − 本次实际收集到的章节」现算——否则 assemble-only 的自动路径会绕过保护。
    if (stages.has("assemble")) {
      const missingTitles = this.skippedScriptChapters.length
        ? this.skippedScriptChapters
        : workingChapters
            .filter((c) => c.enabled !== false && !this.activeChapterIndexes.includes(c.index))
            .map((c) => `第 ${c.index + 1} 章 ${c.title}`);
      if (missingTitles.length > 0) {
        const hadGame = await this.gameArtifactsExist();
        if (hadGame) {
          if (input.requireFullScriptCoverage) {
            throw new Error(
              `单章节模式已中止组装以保护已有游戏内容：以下章节缺少剧本缓存：${missingTitles.join("、")}。` +
                "请先用「顺序生成未完成章节」或全量流程补齐这些章节，再重跑本章。",
            );
          }
          // 未要求强制覆盖时只警告：让用户知道这次组装不会包含这些章节（若它们此前在游戏里，会被移除）
          log({
            step: "组装",
            message: `注意：${missingTitles.length} 个启用章节缺剧本缓存（${missingTitles.join("、")}），本次组装不会包含它们；若之前已生成过这些章节，其场景文件会被移除。建议先用「顺序补全未完成」补齐再组装`,
            level: "warn",
            at: Date.now(),
          });
        } else {
          log({
            step: "组装",
            message: `渐进式组装：${missingTitles.length} 个章节暂无剧本（${missingTitles.join("、")}），先组装已有章节，后续章节生成后会自动补入`,
            level: "warn",
            at: Date.now(),
          });
        }
      }
    }
    let meta: ProjectMeta | null = null;
    if (stages.has("assemble") && this.imageHadFailures && stages.has("image")) {
      // 图像阶段存在失败/中断任务：跳过组装，避免产出缺图残次品。
      // 用户可在「失败项」重试补图后再组装（或手动勾选组装阶段重跑）。
      log({
        step: "组装",
        message: `图像阶段有 ${this.failedTasks.filter((f) => f.step === "图像").length} 个任务失败/中断，已跳过组装（可在「失败项」重试补图后再组装）`,
        level: "warn",
        at: Date.now(),
      });
      this.imageHadFailures = false;
      meta = await this.loadMeta();
      if (!meta) {
        meta = {
          title: this.titleFor(cards!.title),
          gameKey: gameKeyFor(this.titleFor(cards!.title)),
          chapterCount: chapters.length,
          charCount: cards!.characters.length,
          sceneCount: chapters.reduce((n, c) => n + c.scenes.length, 0),
          lineCount: chapters.reduce((n, c) => n + c.scenes.reduce((m, s) => m + s.lines.length, 0), 0),
          outputDir: input.outputDir,
          webgalVersion: SUPPORTED_WEBGAL_VERSION,
          generatedAt: new Date().toISOString(),
        };
      }
    } else if (stages.has("assemble")) {
      log({ step: "组装", message: `组装项目到 ${input.outputDir}…`, level: "info", at: Date.now() });
      // 导出页设置优先（重新组装不再覆盖自定义标题/Game_key）；未设置时按「卡片标题 → 目录名 → 文件名」解析
      const exportTitle = this.titleFor(cards!.title);
      const exportGameKey = /^[a-zA-Z0-9]{6,10}$/.test(this.options.exportGameKey?.trim() ?? "")
        ? this.options.exportGameKey!.trim()
        : gameKeyFor(exportTitle);
      const r = await assembleProject({
        outputDir: input.outputDir,
        title: exportTitle,
        gameKey: exportGameKey,
        templateDir: input.templateDir,
        chapters,
        cards: cards!,
        assets,
        // 文本通道透传（只读 apiKey）：组装据此判定 demo 模式，决定卡片工作副本写 cards.json 还是
        // cards_demo.json。不透传会让组装恒判"演示模式"，把演示卡片写进正式工作副本（跨模式污染）。
        llm: input.llm,
        introCard: this.options.characterIntroCard,
        figureEmotions: this.options.figureEmotions,
        figureActions: this.options.figureActions,
        useBgm: this.options.useBgm,
        useSe: this.options.useSe,
        // 1399：SE 音量透传（设置页「输出与质量」滑杆写入 options.seVolume；缺省 render 用 35）。
        // 该字段未进 GenerationOptions 类型表（白名单外），此处用交集断言读取可选值。
        seVolume: (this.options as GenerationOptions & { seVolume?: number }).seVolume,
        // UI98：「不翻译（使用原文）」时不要写死 zh_CN，按原文语种推断 Default_Language
        // （假名→ja、谚文→ko、CJK→zh_CN、拉丁→en），保证游戏界面语言与正文一致。
        // #1320：界面语言优先用独立的 uiLanguage（导出页写入），缺省跟随翻译目标，再缺省推断。
        language: ((this.options.uiLanguage || this.options.language) as WebgalLanguage) || inferWebgalLanguage(workingNovel.fullText),
        titleCoverMode: this.options.titleCoverMode,
        titleCoverPath: this.options.titleCoverPath,
        titleLogoMode: this.options.titleLogoMode,
        titleLogoPath: this.options.titleLogoPath,
        titleBgmFile: this.options.titleBgmFile,
        titleEnableContinue: this.options.titleEnableContinue,
        titleEnableFlowchart: this.options.titleEnableFlowchart,
        titleEnableAppreciation: this.options.titleEnableAppreciation,
        themeFromArtwork: this.options.themeFromArtwork,
        // 主题取色优先用风格锚点（视觉守门/风格锚点图）；缺失时 assembleProject 内部回退首张背景/CG
        styleReferencePath: `${input.outputDir.replace(/[\\/]+$/, "")}/.novel2vn/cache/images/anchor_style.png`,
        log: (m) => this.log(m, "info", "组装"),
      });
      meta = r.meta;
      log({ step: "组装", message: "项目组装完成！", level: "success", at: Date.now() });
    } else {
      meta = await this.loadMeta();
      if (!meta) {
        meta = {
          title: this.titleFor(cards!.title),
          gameKey: gameKeyFor(this.titleFor(cards!.title)),
          chapterCount: chapters.length,
          charCount: cards!.characters.length,
          sceneCount: chapters.reduce((n, c) => n + c.scenes.length, 0),
          lineCount: chapters.reduce((n, c) => n + c.scenes.reduce((m, s) => m + s.lines.length, 0), 0),
          outputDir: input.outputDir,
          webgalVersion: SUPPORTED_WEBGAL_VERSION,
          generatedAt: new Date().toISOString(),
        };
      }
      log({ step: "组装", message: "未勾选组装阶段，复用已有输出（可前往预览页试玩）", level: "info", at: Date.now() });
    }

    runStart("完成");
    logger.info("pipeline", "管线运行结束", {
      cost: this.cost,
      failedTasks: this.failedTasks.length,
      chapters: chapters.length,
      stages: Array.from(stages),
    });

    if (this.failedTasks.length) {
      log({
        step: "完成",
        message: `有 ${this.failedTasks.length} 个任务失败（已跳过，可在「失败项」定位重试；重新生成时已完成的会复用缓存，只补失败项）`,
        level: "warn",
        at: Date.now(),
      });
    }

    await this.persistFailedTasks();

    return { meta, cards: cards!, chapters, assets, cost: this.cost, failedTasks: this.failedTasks, splitChapters: workingChapters, splitMethod: this.lastSplitMethod, splitDiscarded: this.lastSplitDiscarded };
  }

  private checkAbort(): void {
    if (this.aborted) {
      throw new Error("已中止");
    }
  }
}
