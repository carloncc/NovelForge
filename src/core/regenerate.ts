import type {
  ApiConfig,
  BackgroundReuseMode,
  ChapterScript,
  ExtractionResult,
  FigureDetail,
  ImageTask,
  MaterialAsset,
  PipelineEvent,
  ProjectVisualBible,
} from "./types";
import { DEFAULT_BACKGROUND_REUSE } from "./types";
import { buildImageTasks, DEFAULT_NEGATIVE, expectedImageMetaForTask, runImageTask } from "./images";
import { setImageConcurrency } from "../api/openaiCompatible";
import { buildVoiceJobs, runVoiceJob } from "./voice";
import { concurrencyFor } from "../stores/configMigration";
import { tauri } from "../utils/tauri";
import { updateAssetMap } from "./assetMap";
import { cacheHit, alignChaptersToKeys, readChapterKeys } from "./cache";
import { dedupeSceneIdsAcrossChapters } from "./pipeline";

/** 单个素材重生成的共享上下文 */
export interface RegenContext {
  /** 图像 API（用于图像类重生成） */
  cfg: ApiConfig | undefined;
  /** TTS API（用于配音类重生成） */
  ttsCfg?: ApiConfig | undefined;
  chapters: ChapterScript[];
  cards: ExtractionResult;
  materials: MaterialAsset[];
  outputDir: string;
  log: (ev: PipelineEvent) => void;
  /** 统一画风（跟随生成页设置，保持一致） */
  style?: string;
  /** 是否生成表情差分（跟随生成页设置） */
  figureEmotions?: boolean;
  /** 人物图详细度（跟随生成页设置；core 省图） */
  figureDetail?: FigureDetail;
  /** 是否包含三视图（跟随生成页设置） */
  threeView?: boolean;
  /** 是否包含动作立绘（跟随生成页设置） */
  actions?: boolean;
  /** 多模态模型自检（重生成时同样生效） */
  verifyCfg?: ApiConfig;
  /** 多模态模型：生成前把参考图描述成文字合入提示词（重生成时同样生效） */
  visionCfg?: ApiConfig;
  /** 文本 LLM：内容审查时用 LLM 改写提示词重试（与生成管线一致） */
  safeRewriteCfg?: ApiConfig;
  /** 固定种子（跟随生成页设置，保持与管线一致） */
  imageSeed?: number;
  /** 是否启用风格锚点（跟随生成页设置） */
  styleAnchor?: boolean;
  /** 同一地点在单章内的背景上限（跟随生成页设置；与主管线同口径，否则重生成会多建/漏建背景） */
  backgroundsPerLocation?: number;
  /** 背景复用口径（#1580，跟随生成页设置；与主管线同口径，否则重生成会多建/漏建背景） */
  backgroundReuse?: BackgroundReuseMode;
  visualBible?: ProjectVisualBible;
}

interface RegenImageResult {
  task: ImageTask;
  path: string;
}

function cacheRootFor(outputDir: string): string {
  return `${outputDir}/.novel2vn/cache`;
}

/** 把单个素材重新生成的结果合并进 assets.json，供「组装」阶段读取 */
async function mergeAssetMap(outputDir: string, results: RegenImageResult[]): Promise<void> {
  await updateAssetMap(outputDir, (map) => {
    for (const regenerated of results) {
      const target = regenerated.task.kind === "background" ? map.bg
        : regenerated.task.kind === "cg" ? map.cg
        : regenerated.task.kind === "figure" || regenerated.task.kind === "threeview" || regenerated.task.kind === "action" ? map.figure
        : map.item;
      target[regenerated.task.id] = regenerated.path;
      // #1580：同桶场景共用这一张——别名不写进映射，重生成后那些场景会退回"沿用上一张背景"
      if (regenerated.task.kind === "background") {
        for (const sid of regenerated.task.bgSceneIds ?? []) {
          if (sid !== regenerated.task.id) target[sid] = regenerated.path;
        }
      }
    }
  });
}

export interface RegenBatchStats {
  /** 尝试后失败的任务数（不含被中断跳过的） */
  failed: number;
  /** 是否因中断提前结束 */
  aborted: boolean;
  /** 失败任务的 id/用途（供调用方登记「失败项」并支持逐条重试） */
  failedTasks: { id: string; usage: string }[];
}

async function markDependentImageCachesStale(ctx: RegenContext, tasks: ImageTask[], sourceId: string): Promise<void> {
  const dependents = tasks.filter((task) => task.refFromTask === sourceId || task.refFromTasks?.includes(sourceId));
  const cacheDir = `${cacheRootFor(ctx.outputDir)}/images`;
  for (const task of dependents) {
    const path = await cacheHit(cacheDir, task.fileName);
    if (!path) continue;
    const meta = expectedImageMetaForTask(task, ctx.cfg, DEFAULT_NEGATIVE);
    meta.identityFingerprint = "invalidated";
    try {
      // Keep paid image bytes recoverable, including legacy images without metadata.
      await tauri.writeTextFile(`${path}.meta.json`, JSON.stringify(meta));
    } catch (error) {
      ctx.log({ step: "素材", message: `参考图已更新，但关联图片缓存标记失败：${task.usage ?? task.id}（${String(error).slice(0, 160)}）`,
        level: "warn", at: Date.now() });
    }
  }
}

/**
 * 按条件重新生成一批图像任务（跳过缓存、覆盖旧文件）。
 * predicate 接收单个任务，返回 true 的任务会被重生成。
 * signal.aborted() 返回 true 时停止调度后续任务（进行中的单张请求无法中断，完成即止）。
 * onProgress 每完成一张回调一次（done/total/label/path），用于界面显示实时进度并逐张刷新缩略图。
 * stats 为可选出参：批量结束后写入失败/中断统计，供调用方如实汇报（避免把失败当成功）。
 */
export async function regenerateImages(
  ctx: RegenContext,
  predicate: (task: ImageTask) => boolean,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string, path?: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  const cacheRoot = cacheRootFor(ctx.outputDir);
  // 跨章场景 id 去重必须在重建任务前做：管线只在运行内去重（结果不落盘），重启后素材页重生成
  // 若不去重，跨章同 id 的 bg/cg 会挤进同一个文件（互相覆盖 + 重复计费）。函数幂等。
  dedupeSceneIdsAcrossChapters(ctx.chapters);
  const approvedBible = ctx.visualBible?.status === "approved" ? ctx.visualBible : undefined;
  const allTasks = buildImageTasks(ctx.chapters, ctx.cards, {
    figureEmotions: ctx.figureEmotions ?? true,
    detail: ctx.figureDetail ?? "full",
    threeView: ctx.threeView !== false,
    actions: ctx.actions !== false,
    // 0 = 调用方不额外限制动作数（手动重生成要能覆盖全部动作）。
    // 注意这**不是**「全量」的保证：角色图片档位（次要角色/路人）仍是硬上限，
    // 与主管线/补缺/单章跳过判定共用 core/figureBudget.ts 的同一份预算。
    maxActionsPerCharacter: 0,
    style: approvedBible?.styleDescription ?? ctx.style,
    feedback,
    baseSeed: ctx.imageSeed,
    styleAnchor: approvedBible ? false : ctx.styleAnchor !== false,
    backgroundsPerLocation: ctx.backgroundsPerLocation ?? 0,
    backgroundReuse: ctx.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE,
  });
  const tasks = allTasks.filter(predicate);
  if (!tasks.length) return [];

  // 风格锚点：复用管线已生成的锚点图，保持重生成素材与整体画风一致
  const anchorPath = !approvedBible && ctx.styleAnchor !== false
    ? await tauri
        .pathExists(`${cacheRoot}/images/anchor_style.png`)
        .then((ok) => (ok ? `${cacheRoot}/images/anchor_style.png` : undefined))
        .catch(() => undefined)
    : undefined;

  // 图生图参考链：三视图 → 默认立绘 → 表情；任一被重生成后立即更新参考路径
  const figureBase: Record<string, string> = {};
  const referenceIds = new Set(tasks.flatMap((task) => [
    ...(task.refFromTask ? [task.refFromTask] : []), ...(task.refFromTasks ?? []),
  ]));
  for (const referenceId of referenceIds) {
    const refTask = allTasks.find((candidate) => candidate.id === referenceId);
    if (!refTask) continue;
    // 同时预载主身份与同框人物；扩展名按实际缓存探测，避免漏掉 JPEG/WebP 依赖。
    const cached = await cacheHit(`${cacheRoot}/images`, refTask.fileName).catch(() => null);
    if (cached) figureBase[referenceId] = cached;
  }

  const total = tasks.length;
  let done = 0;
  const results: RegenImageResult[] = [];
  // 单张失败只跳过该张、继续其余任务：此前任一任务抛错会导致 Promise.all 整体失败，
  // 中断点之后的所有任务不再执行，"补全缺失"每次都剩下一批漏网。
  const failed: { id: string; usage: string }[] = [];
  // 每完成一张立即增量合并进 assets.json：批量重生成过程中素材页也能逐张看到新图。
  // B68（重生成侧）：逐张 updateAssetMap 是全量读改写，批量重建上百张会写上百次；
  // 改为 150ms 合并窗口批量写一次，同一窗口内完成的图共写一次。
  // 语义保持：mergeIncremental 返回的 Promise 仍保证「包含这一张」的合并完成后才 resolve，
  // onProgress 前先落盘的顺序不变（前端 onProgress 立即读 assets.json 仍能看到该张）。
  const MERGE_COALESCE_MS = 150;
  let mergeChain: Promise<void> = Promise.resolve();
  let mergeScheduled: Promise<void> | null = null;
  const pendingMerges: RegenImageResult[] = [];
  const mergeIncremental = (r: RegenImageResult): Promise<void> => {
    pendingMerges.push(r);
    if (!mergeScheduled) {
      mergeScheduled = new Promise<void>((resolve) => {
        setTimeout(resolve, MERGE_COALESCE_MS);
      }).then(async () => {
        mergeScheduled = null;
        const batch = pendingMerges.splice(0, pendingMerges.length);
        if (!batch.length) return;
        // .catch 防止单次映射写失败毒化整条链（否则后续所有合并被跳过、整批连带失败）
        mergeChain = mergeChain.then(() => mergeAssetMap(ctx.outputDir, batch)).catch((e) => {
          ctx.log({
            step: "素材",
            message: `素材映射合并失败（该批新图未入映射，可用「补全缺失图片」修复）：${String(e).slice(0, 120)}`,
            level: "warn",
            at: Date.now(),
          });
        });
        await mergeChain;
      });
    }
    return mergeScheduled;
  };
  // 图像并发封顶 8：避免配置的 30 并发打爆第三方图片服务触发 429
  const concurrency = Math.min(8, concurrencyFor(ctx.cfg, "image"));
  // 图片请求限流跟随该 API 自己的并发配置（与生成管线一致），各 API 互不影响
  if (ctx.cfg) setImageConcurrency(ctx.cfg, concurrency);
  // 图生图参考链：threeview → 默认立绘(normal) → 表情(emotion) → 动作(action)。
  // refFromTask 依赖必须先完成，故按依赖分层批处理：同一层内并发，层间串行。
  const layerOf = (task: ImageTask): number => {
    if (task.kind === "threeview") return 0;
    if (task.kind === "figure") return task.emotion === "normal" ? 1 : 2;
    if (task.kind === "action") return 3;
    if (task.kind === "item") return 4;
    if (task.kind === "background") return 5;
    if (task.kind === "cg") return 6;
    return 7;
  };
  const byLayer = new Map<number, ImageTask[]>();
  for (const task of tasks) {
    const layer = layerOf(task);
    const arr = byLayer.get(layer) ?? [];
    arr.push(task);
    byLayer.set(layer, arr);
  }
  const layers = [...byLayer.keys()].sort((a, b) => a - b);
  for (const layer of layers) {
    if (signal?.aborted()) {
      ctx.log({
        step: "素材",
        message: `已中断（已完成 ${done}/${total}，其余未再生成）`,
        level: "warn",
        at: Date.now(),
      });
      break;
    }
    const layerTasks = byLayer.get(layer)!;
    let idx = 0;
    const worker = async (): Promise<void> => {
      while (idx < layerTasks.length) {
        if (signal?.aborted()) return;
        const task = layerTasks[idx++];
        let path: string | null = null;
        try {
          path = await runImageTask(ctx.cfg, task, cacheRoot, ctx.log, {
            materials: ctx.materials,
            force: true,
            figureBase,
            visualBible: approvedBible,
            outputDir: ctx.outputDir,
            verifyCfg: ctx.verifyCfg,
            visionCfg: ctx.visionCfg,
            safeRewriteCfg: ctx.safeRewriteCfg,
            styleAnchorPath: anchorPath,
            // 把「停止」信号透传进单张任务：中止后连参考图描述/生成/重试都不再发起
            isAborted: () => signal?.aborted() === true,
          });
        } catch (e) {
          // runImageTask 内部已记录失败详情；这里只记账并继续，不中断整批
          failed.push({ id: task.id, usage: task.usage ?? task.fileName });
          ctx.log({
            step: "素材",
            message: `已跳过失败任务，继续其余重生成：${task.usage ?? task.fileName}`,
            level: "warn",
            at: Date.now(),
          });
        }
        // 已中止且本任务未产出：不计进度、不上屏（避免「点了停止进度条还在涨」）
        if (!path && signal?.aborted()) return;
        done++;
        if (path) {
          results.push({ task, path });
          figureBase[task.id] = path;
          await markDependentImageCachesStale(ctx, allTasks, task.id);
          // 先合并映射再回调：前端 onProgress 立即读 assets.json 时已包含新图
          await mergeIncremental({ task, path });
          onProgress?.(done, total, task.usage ?? task.fileName, path);
        } else {
          onProgress?.(done, total, task.usage ?? task.fileName);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, layerTasks.length) }, () => worker()));
  }
  if (failed.length) {
    ctx.log({
      step: "素材",
      message: `批量重生成结束，${failed.length} 个任务失败已跳过：${failed.slice(0, 8).map((f) => f.usage).join("、")}${failed.length > 8 ? "…" : ""}`,
      level: "warn",
      at: Date.now(),
    });
  }
  if (stats) {
    stats.failed = failed.length;
    stats.aborted = signal?.aborted() === true;
    stats.failedTasks = failed.map((f) => ({ ...f }));
  }
  return results;
}

export function imageTaskMatchesSelectionKey(task: ImageTask, key: string): boolean {
  const parts = key.split(":");
  switch (parts[0]) {
    case "threeview": {
      const characterId = parts[1];
      return (task.kind === "threeview" && task.id === `${characterId}_threeview`)
        || ((task.kind === "figure" || task.kind === "action") && task.characterId === characterId);
    }
    case "figure":
      return task.kind === "figure" && task.id === (parts[2] === "normal" ? parts[1] : parts.length >= 3 ? `${parts[1]}_${parts[2]}` : parts[1]);
    case "action":
      return task.kind === "action" && task.id === `${parts[1]}_act_${parts[2]}`;
    case "item":
      return task.kind === "item" && task.id === parts[1];
    case "bg":
      return task.kind === "background" && task.id === parts[1];
    case "cg":
      // 选择键为 1-based 显示章号（cg:1:s1），任务 id 已是纯 scene.id（去章节号后不再含章节信息）
      return task.kind === "cg" && task.id === parts[2];
    default:
      return false;
  }
}

/** 重新生成某个角色的全部立绘（默认 + 表情差分） */
export function regenerateCharacterFigures(
  ctx: RegenContext,
  charId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  return regenerateImages(ctx, (task) => task.kind === "figure" && task.characterId === charId, feedback, signal, onProgress, stats);
}

/** 重新生成某个角色的三视图；由于它是立绘/表情/动作的图生图基准，会级联重生成该角色全部图像 */
export function regenerateCharacterThreeView(
  ctx: RegenContext,
  charId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  const selectedTasks = selectCharacterThreeViewRegenerationTasks(ctx, charId, feedback);
  const selectedKeys = new Set(selectedTasks.map((task) => `${task.kind}:${task.id}:${task.fileName}`));
  return regenerateImages(
    { ...ctx, threeView: true, actions: true },
    (task) => selectedKeys.has(`${task.kind}:${task.id}:${task.fileName}`),
    feedback,
    signal,
    onProgress,
    stats,
  );
}

export function selectCharacterThreeViewRegenerationTasks(
  ctx: RegenContext,
  charId: string,
  feedback?: string,
): ImageTask[] {
  const character = ctx.cards.characters.find((candidate) => candidate.id === charId);
  if (!character) return [];
  const approvedBible = ctx.visualBible?.status === "approved" ? ctx.visualBible : undefined;
  return buildImageTasks([], {
    title: ctx.cards.title,
    characters: [character],
    scenes: [],
    items: [],
  }, {
    figureEmotions: ctx.figureEmotions ?? true,
    // 与 regenerateImages 重建任务的口径完全一致：否则「联动全部」漏掉第 3 个起的动作、
    // core 档还会多出不该生成的表情差分，选中的任务与实际重建的任务对不上
    detail: ctx.figureDetail ?? "full",
    threeView: true,
    actions: true,
    maxActionsPerCharacter: 0,
    style: approvedBible?.styleDescription ?? ctx.style,
    feedback,
    baseSeed: ctx.imageSeed,
    styleAnchor: false,
    backgroundsPerLocation: ctx.backgroundsPerLocation ?? 0,
    backgroundReuse: ctx.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE,
  });
}

/** 重新生成某个角色的单个动作立绘 */
export function regenerateCharacterAction(
  ctx: RegenContext,
  charId: string,
  actionId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  return regenerateImages(ctx, (t) => t.kind === "action" && t.id === `${charId}_act_${actionId}`, feedback, signal, onProgress, stats);
}

/** 重新生成某个物品图 */
export function regenerateItemImage(
  ctx: RegenContext,
  itemId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  return regenerateImages(ctx, (t) => t.kind === "item" && t.id === itemId, feedback, signal, onProgress, stats);
}

/** 重新生成某个场景背景图
 *  #1580：复用口径下一张图服务同桶的多个场景，素材页点的那张图可能不是桶的代表场景——
 *  只按 id 匹配会让「重新生成这张背景」对别名场景完全失效（点了没反应）。 */
export function regenerateBackground(
  ctx: RegenContext,
  sceneId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  return regenerateImages(
    ctx,
    (t) => t.kind === "background" && (t.id === sceneId || (t.bgSceneIds ?? []).includes(sceneId)),
    feedback,
    signal,
    onProgress,
    stats,
  );
}

/** 重新生成某张 CG
 * @param chapterNo 0-based 章号（仅保留参数兼容，CG 键已改为纯 scene.id，不再含章节号）；
 * 调用方若持有 1-based 显示章号需先 -1（GeneratePage.regenCgRow 已做 chapter-1）。
 */
export function regenerateCg(
  ctx: RegenContext,
  chapterNo: number,
  sceneId: string,
  feedback?: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
  stats?: RegenBatchStats,
): Promise<RegenImageResult[]> {
  void chapterNo;
  return regenerateImages(ctx, (t) => t.kind === "cg" && t.id === sceneId, feedback, signal, onProgress, stats);
}

async function mergeVocal(outputDir: string, key: string, path: string): Promise<void> {
  await updateAssetMap(outputDir, (map) => { map.vocal[key] = path; });
}

export function imageTaskIdentity(task: ImageTask): string {
  return `${task.kind}:${task.id}:${task.fileName}`;
}

/** 重新生成某一句对白的配音（isAborted 供批量/重试链路的停止信号透传） */
export async function regenerateVoiceLine(ctx: RegenContext, key: string, isAborted?: () => boolean): Promise<string | null> {
  const tts = ctx.ttsCfg;
  if (!tts) return null;
  const jobs = buildVoiceJobs(tts, await alignedVoiceChapters(ctx), ctx.cards.characters);
  const job = jobs.find((j) => j.key === key);
  if (!job) return null;
  const path = await runVoiceJob(tts, job, cacheRootFor(ctx.outputDir), ctx.log, true, isAborted);
  if (path) await mergeVocal(ctx.outputDir, key, path);
  return path;
}

/**
 * 把 ctx.chapters 对齐到产出键再建配音 job。
 *
 * 重启后 `ctx.chapters` 来自磁盘（chapter 是 novel index、scene.id 是去重前的），而 assets.json 里的
 * 配音键是产出形态 —— 不对齐就会算出不存在的键：素材页点「重配」返回 null（按钮点了没反应）。
 * 同一会话内（内存形态）由 alignChaptersToKeys 的覆盖判据识别为「已对齐」并原样返回。
 */
async function alignedVoiceChapters(ctx: RegenContext): Promise<ChapterScript[]> {
  const keys = await readChapterKeys(ctx.outputDir);
  return alignChaptersToKeys(ctx.chapters, keys);
}

/** 重新生成某个角色的全部配音（并发执行，无依赖）。返回成功与失败句数，供界面如实汇报 */
export async function regenerateCharacterVoice(
  ctx: RegenContext,
  charId: string,
  signal?: { aborted: () => boolean },
  onProgress?: (done: number, total: number, label: string) => void,
): Promise<{ count: number; failed: number }> {
  const tts = ctx.ttsCfg;
  if (!tts) return { count: 0, failed: 0 };
  const jobs = buildVoiceJobs(tts, await alignedVoiceChapters(ctx), ctx.cards.characters).filter((j) => j.charId === charId);
  const total = jobs.length;
  const concurrency = concurrencyFor(ctx.ttsCfg, "tts");
  let done = 0;
  let count = 0;
  let failed = 0;
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < jobs.length) {
      if (signal?.aborted()) return;
      const job = jobs[idx++];
      const path = await runVoiceJob(tts, job, cacheRootFor(ctx.outputDir), ctx.log, true, () => signal?.aborted() === true);
      done++;
      onProgress?.(done, total, `${job.voice}「${job.text.slice(0, 12)}…」`);
      if (path) {
        await mergeVocal(ctx.outputDir, job.key, path);
        count++;
      } else if (signal?.aborted()) {
        return; // 中止：不计失败（避免停止后失败数虚增）
      } else {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
  return { count, failed };
}
