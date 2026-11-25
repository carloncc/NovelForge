import type {
  BackgroundReuseMode,
  ChapterScript,
  CharacterAction,
  CharacterCard,
  CharacterCostume,
  ExtractionResult,
  FailedTask,
  FigureDetail,
  FigureTier,
  ImageReference,
  ImageTask,
  ItemCard,
  MaterialAsset,
  PipelineEvent,
  ProjectVisualBible,
  VisualBibleCacheBinding,
} from "./types";
import type { ApiConfig } from "./types";
import { DEFAULT_BACKGROUND_REUSE } from "./types";
import { generateImage, ReferenceImageError, VisionApiError, setImageConcurrency, chatCompletion } from "../api/openaiCompatible";
import { rawReferenceBase64, referenceRouteRejection, resolveImageModelCapabilities } from "../api/providers";
import { resolveImageTemplate } from "../api/templates";
import { editImageVariant, editImageWithReferences, supportsImageEdits } from "../api/imageEdits";
import { verifyImage } from "./selfcheck";
import { runFaceCompositeTask } from "./faceComposite";
import { isExpressionDiffTask, verifyExpressionFiles } from "./spriteVerify";
import { describeReferenceImageCached } from "./recognize";
import { tauri } from "../utils/tauri";
import { errMsg } from "../utils/errors";
import { pngAlphaStats, transparentBackgroundIgnored } from "../utils/pngAlpha";
import { compositeSolidColor } from "../utils/nodeCutout";
import { classifyError } from "../utils/errorClassifier";
import { sanitizePrompt, appendSafeStyleSuffix } from "../utils/promptRewriter";
import { cutoutErrorHint } from "../utils/cutoutErrorHint";
import { detectedImageExtension, imageMimeForBase64, imageMimeForPath } from "../utils/mime";
export { detectedImageExtension } from "../utils/mime";
import { configState } from "../stores/config";
import { cacheDirFor, cacheHit, IMAGE_EXTS, stripImageExt } from "./cache";
import { moveToRecovery } from "../utils/fileRecovery";
import { sanitizeId } from "./render";
import { log as logger } from "../utils/logger";
import { readAssetMap, updateAssetMap } from "./assetMap";
import { safeSlice } from "../utils/text";
import { capByBudget, figureBudgetFor, resolveFigureTier } from "./figureBudget";
import { imageUsageReport, usageIsKnown } from "./imageUsage";
import { contentHash64, stableHash } from "./ids";

interface ImageResultMap {
  bg: Record<string, string>;
  cg: Record<string, string>;
  figure: Record<string, string>;
  item: Record<string, string>;
}

/** B77：figure 映射被 threeview/figure/action 三类任务共用键空间，同键任务互相覆盖且只事后告警。
 *  构建期显式抛错并带上冲突键与来源，便于定位是角色 id / 表情 id / 动作 id 的哪组撞了。 */
class ImageTaskKeyConflictError extends Error {
  readonly code = "IMAGE_TASK_KEY_CONFLICT" as const;
  readonly key: string;
  readonly sources: string[];

  constructor(key: string, sources: string[]) {
    super(`IMAGE_TASK_KEY_CONFLICT: 图像任务键 "${key}" 被多个来源共用（${sources.join(" 与 ")}），后生成的图会覆盖先生成的`);
    this.name = "ImageTaskKeyConflictError";
    this.key = key;
    this.sources = sources;
  }
}

function nameContains(name: string, keywords: string[]): boolean {
  return keywords.some((k) => k && name.includes(k));
}

/** 标准 5 表情（core 档与「角色卡没有自定义表情集」时的缺省；导出供素材页等共用，避免多处各抄一份） */
export const FIGURE_EMOTIONS = ["normal", "happy", "sad", "angry", "surprised"];

/**
 * 本章出现的角色 id：台词说话人（含分支选项）＋场景出场表；旁白不算。
 * 单章模式的图像任务裁剪与章节灯（chapterAssets）共用同一口径，两边一致才能收敛。
 */
export function chapterCharacterIds(chapter: ChapterScript): Set<string> {
  const out = new Set<string>();
  const add = (id?: string): void => {
    if (!id || id === "narrator") return;
    out.add(id);
  };
  for (const scene of chapter.scenes) {
    for (const id of scene.figures ?? []) add(id);
    for (const line of scene.lines ?? []) {
      if (line.type === "dialogue") add(line.characterId);
    }
    for (const choice of scene.choices ?? []) {
      for (const line of choice.lines ?? []) {
        if (line.type === "dialogue") add(line.characterId);
      }
    }
  }
  return out;
}

/** 本章 itemEvents 引用到的物品 id。 */
export function chapterItemIds(chapter: ChapterScript): Set<string> {
  const out = new Set<string>();
  for (const scene of chapter.scenes) {
    for (const ev of scene.itemEvents ?? []) {
      if (ev.itemId) out.add(ev.itemId);
    }
  }
  return out;
}

/** 分镜出场角色命中的是哪一层：declared=分镜自报，scene-figures=场景出场表，scene-inferred=场景级推断，none=查不到 */
type ShotCharacterSource = "declared" | "scene-figures" | "scene-inferred" | "none";

interface ShotCharacterResolution {
  /** 有效角色 id（已过滤无效 id；顺序稳定：声明序 → 场景表序 → 同场分镜序 → 说话人序） */
  ids: string[];
  source: ShotCharacterSource;
}

/** 兜底推断可用的场景结构（结构化类型，纯函数单测可直接喂字面量） */
interface ShotCharacterScene {
  figures?: string[];
  shots?: { characters?: string[] }[];
  lines?: { type?: string; characterId?: string }[];
  choices?: { lines?: { type?: string; characterId?: string }[] }[];
}

/**
 * 场景级候选角色：同场景**其它分镜已声明**的角色（按分镜序）＋ 本场景台词说话人（含分支，按台词序）。
 * 去重保序，只保留角色卡里存在的 id；"narrator" 不算人。
 * 与 chapterCharacterIds 同为场景/台词级口径，但这里只当**候选集**，正确性由调用方的门控保证。
 */
function sceneCastCandidates(scene: ShotCharacterScene, validIds: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined): void => {
    if (!id || id === "narrator" || seen.has(id) || !validIds.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const shot of scene.shots ?? []) for (const id of shot.characters ?? []) add(id);
  const groups: { type?: string; characterId?: string }[][] = [scene.lines ?? []];
  for (const choice of scene.choices ?? []) groups.push(choice.lines ?? []);
  for (const lines of groups) {
    for (const line of lines) if (line?.type === "dialogue") add(line.characterId);
  }
  return out;
}

/**
 * 单个分镜的出场角色（图片小说），分层兜底且**完全确定性**（同输入必得同输出，便于缓存与单测）：
 *   1. declared      —— 分镜自己声明的 characters（权威口径）
 *   2. scene-figures —— 场景出场表 scene.figures（模型自己在场景级给出的口径）
 *   3. scene-inferred—— allowSceneInference=true 时才走：同场景其它分镜声明的角色 ＋ 场景台词说话人
 *   4. none          —— 查不到，留空（调用方必须显式告警：这类分镜只能纯文本生图）
 *
 * 第 3 层为什么默认关闭（allowSceneInference 默认 false，实测数据支撑，见下）：
 * 线上项目 4256-图片版（4 章 / 219 张分镜）里 characters 为空的 17 张逐张核过——12 张是
 * 真正的无人物镜头（赛马场全景/赛马冲刺/古民宅外景/游乐园全景/火箭发射/作者后记书桌，其中 5 张
 * 提示词里直接写了 "no characters"），模型留空是**对的**；无条件兜底会把主角的脸硬塞进这些
 * 空镜，比"漂移"更刺眼。同场景其它分镜/台词说话人只能证明"这个场景有这些人"，不能证明
 * "这张画面里有这个人"。故第 3 层做成显式开关（buildImageTasks 的 shotCharacterFallback:"scene"），
 * 由要"宁可多参考也不留白"的项目显式打开。
 */
export function resolveShotCharacters(
  shot: { characters?: string[] },
  scene: ShotCharacterScene,
  validIds: Set<string>,
  opts: { allowSceneInference?: boolean } = {},
): ShotCharacterResolution {
  const declared = (shot.characters ?? []).filter((id) => validIds.has(id));
  if (declared.length) return { ids: declared, source: "declared" };
  const figures = (scene.figures ?? []).filter((id) => validIds.has(id));
  if (figures.length) return { ids: figures, source: "scene-figures" };
  if (opts.allowSceneInference) {
    const inferred = sceneCastCandidates(scene, validIds);
    if (inferred.length) return { ids: inferred, source: "scene-inferred" };
  }
  return { ids: [], source: "none" };
}

/**
 * 单个分镜的出场角色（旧签名，只做「声明 → scene.figures」两层兜底，等价于
 * resolveShotCharacters(..., { allowSceneInference: false }).ids）。保留给只需要 id 列表的调用方/单测。
 */
export function shotCharacterIdsOfTask(
  shot: { characters?: string[] },
  scene: ShotCharacterScene,
  validIds: Set<string>,
): string[] {
  return resolveShotCharacters(shot, scene, validIds).ids;
}

/**
 * 图片小说需要「角色基准图」的角色 id 集合：只算**真正有分镜**的角色。
 * 旧实现给全部角色都出基准图——不出场的角色纯属白花钱（#809 省成本的口径）。
 * 口径与分镜任务构建完全一致（resolveShotCharacters，含同一份 allowSceneInference 开关），
 * 否则会出现"分镜要参考、基准图没建"的断链。
 */
function imageOnlyBaselineCharacterIds(
  chapters: ChapterScript[],
  validIds: Set<string>,
  chapterIndexes?: Set<number>,
  allowSceneInference = false,
): Set<string> {
  const out = new Set<string>();
  for (const chapter of chapters) {
    if (chapterIndexes && !chapterIndexes.has(chapter.chapter)) continue;
    for (const scene of chapter.scenes) {
      for (const shot of scene.shots ?? []) {
        for (const id of resolveShotCharacters(shot, scene, validIds, { allowSceneInference }).ids) out.add(id);
      }
    }
  }
  return out;
}

// 情绪提示词：必须足够明确（五官/眉/嘴），否则模型会把不同情绪画成雷同的笑脸；
// 所有情绪统一约束自然站姿+手臂下垂，避免模型给表情加戏配怪手势。
const NATURAL_POSE_GUARD = ", arms relaxed at sides, natural relaxed standing pose, no hand gestures";
const EMOTION_PROMPT_SUFFIX: Record<string, string> = {
  normal: ", calm neutral expression, mouth closed, looking straight ahead, standing upright straight, symmetric front-facing pose, feet planted on the ground, arms relaxed at sides",
  happy: ", joyful bright smile with teeth showing, eyes slightly squinted with happiness, genuinely cheerful laughing expression, radiant happy face" + NATURAL_POSE_GUARD,
  sad: ", clearly sad crying expression, eyebrows tilted up, mouth frowning downward, watery teary eyes, absolutely no smile, sorrowful distressed face" + NATURAL_POSE_GUARD,
  angry: ", clearly angry irritated expression, furrowed sharp angry eyebrows, glaring narrowed eyes, tight frowning mouth, absolutely no smile, fierce annoyed face" + NATURAL_POSE_GUARD,
  surprised: ", shocked surprised expression, eyes wide open, mouth open in surprise, raised eyebrows, absolutely no smile" + NATURAL_POSE_GUARD,
};

// 非 happy 情绪时，把基础提示里的"笑"类正面表情词清掉，避免模型仍按基础画笑脸
const SMILE_FACE_WORDS = /\b(smiling|smile|grinning|grin|chuckle|laughing|laugh|cheerful|joyful|cheery|gleeful|radiant|merry|happy)\b/gi;
// 立绘人像只换表情不换姿势：所有情绪都清掉基础提示里的手势/动态姿势词，只保留自然站姿。
// 此前只在 normal 时清理，happy 等情绪会把基础里的挥手/指物/比耶等手势带进来，配上表情就成了怪动作。
const FIGURE_GESTURE_WORDS = /\b(one hand raised|hand raised in a \w+ wave|waving|waves|waved|waving one hand|pointing|thumbs up|peace sign|hand on hip|hands on hips|winking|giving a wave)\b/gi;

function emotionPrompt(base: string, emo: string, label?: string): string {
  let p = stripBackground(base);
  if (emo !== "happy") {
    p = p.replace(SMILE_FACE_WORDS, " ");
  }
  p = p.replace(FIGURE_GESTURE_WORDS, " ");
  // 自定义表情（表外键）：旧实现后缀为空，生成的图彼此都与 normal 雷同；这里补显式表情约束
  const specific = EMOTION_PROMPT_SUFFIX[emo]
    ?? `, clearly showing the "${label || emo}" facial expression, expressive face with matching eyes, eyebrows and mouth` + NATURAL_POSE_GUARD;
  return p.replace(/\s{2,}/g, " ").trim() + specific;
}

// 动作立绘：只做 prompt 里明确写出的姿态要素，其余一律保持自然放松站姿。
// 严禁模型自行脑补手势——此前的 "clearly performing the described hand gesture"
// 会逼模型给纯表情动作（如撒娇鼓脸）凭空配一个举手，出来全是怪动作。
const ACTION_CLARITY_HINT = ", perform only the pose elements explicitly described above, everything else in a natural relaxed standing pose with arms resting naturally at sides, do not invent any hand gestures, no raised hands, no waving, no pointing, no peace sign, no thumbs up, no hands on hips unless explicitly described, full body visible";

/** 表情差分编辑指令（GPT-Image 编辑模式）：只改表情 + 明确的保持不变清单（模型对"保持不变"更敏感） */
const EMOTION_EDIT_HINT: Record<string, string> = {
  happy: "happy, smiling brightly with cheerful eyes and mouth",
  sad: "sad, sorrowful expression with downturned mouth and teary eyes",
  angry: "angry, frowning with furrowed brows and sharp eyes",
  surprised: "surprised, wide eyes and slightly open mouth",
  shy: "shy, blushing with slightly averted eyes",
};

export function expressionEditPrompt(task: ImageTask): string {
  const key = (task.emotion ?? "").toLowerCase();
  const hint = EMOTION_EDIT_HINT[key] ?? (key || "the requested emotion");
  const selfCheckFix = /IMPORTANT FIX:\s*([\s\S]*)/.exec(task.prompt)?.[1]?.trim();
  const corrections = [task.editInstructions?.trim(), selfCheckFix].filter(Boolean);
  return [
    `Edit this character sprite: change ONLY the facial expression to "${hint}".`,
    "Keep everything else exactly the same: identical character and face, same hairstyle and hair color, same outfit and accessories, same body pose and arm position, same framing and crop, same lighting and shadows, same plain green screen background if present, preserve any existing background transparency, same anime art style.",
    "Do not redesign or restyle the character. Do not change the pose. Do not add text, watermark, logos, extra hands or extra limbs.",
    ...(corrections.length ? [`Apply these requested corrections while preserving the character identity: ${corrections.join("; ")}`] : []),
  ].join(" ");
}

// 统一画风：保证同一项目内所有立绘/背景/CG 视觉风格一致（同一个"维度"）
const DEFAULT_STYLE =
  "unified Japanese anime style, cel shading, clean line art, cohesive color palette, high quality illustration, no text, no writing, no signs, no letters";
const STYLE_HINT = "consistent art direction, same visual style, no dimension change";

// 统一负面提示词：避免低质量/畸形/水印等破坏画风与观感的元素。
// 导出供单测逐字比对 `<图>.meta.json` 的 negativePrompt（缓存命中判据的一部分，见 imageMetaForTask）。
export const DEFAULT_NEGATIVE =
  "lowres, bad anatomy, bad hands, extra fingers, mutated hands, deformed, disfigured, missing fingers, extra digit, watermark, signature, text, logo, jpeg artifacts, blurry, noise, low quality, worst quality, black background, dark background, white background, gray background, plain background, solid color background, gradient background, empty background, scenery, landscape";

// 立绘/物品强制纯色背景：生成纯色底，色度键可稳定抠出透明底（统一使用亮绿色 chroma key green）
// 与视觉守门绿幕 prompt 保持一致结构：明确"背景区域每个像素都是同一种绿"，并排除黑/白/灰等
// 会被色度键误判的底色（此前多个项目出现 AI 画纯黑底，导致黑色前景被色度键误抠）。
//
// 【发丝/缝隙反阴影加固】AI 对蓬松头发的发丝间隙、衣服褶皱、手指缝隙天然会加"体积阴影/自阴影/环境光遮蔽"
// 让图更立体，但这会导致抠图后这些缝隙残留偏绿暗块。本段前置追加（靠近主提示词，模型权重更高），
// 显式禁止：发丝间/手指间/衣缝间也必须是同一纯绿，禁止任何体积阴影、自阴影、边缘暗化。
const FIGURE_BG_SUFFIX =
  ", solid chroma key green #00FF00 background filling 100% of every exposed area including all gaps between hair strands, between fingers, between clothing folds, and around every body contour edge, the background in these gaps is the EXACT same pure #00FF00 green as the rest of the background, absolutely no volumetric shadow, no self-shadow, no depth darkening, no ambient occlusion, no contact shadow anywhere on the background, the character's silhouette must sit on flat uniform green with no darker green outline ring, on a solid chroma key green background, the background is pure #00FF00 green, completely uniform flat color filling 100% of the background area edge-to-edge, every single pixel of the background area is exactly the same green, absolutely no gradient, no pattern, no texture, no lighting variation, no other colors in the background, no white, no black, no gray, no dark, no light, no scenery, no floor, no objects, no shadow under character, no green elements on the character, character stands centered with green background visible on all four sides, full body visible from head to feet including shoes, the whole figure fits inside the frame with the complete head and both feet clearly visible, nothing cropped, no half-body framing, no close-up, no waist-up composition";
const ITEM_BG_SUFFIX =
  ", object isolated for transparent cutout, on a solid chroma key green background #00FF00 filling 100% of every exposed area including gaps and around the complete object silhouette, the background is exactly uniform pure green with no gradient, pattern, texture, reflection, floor, shadow or text, dark and black parts of the object remain fully opaque with their original colors, no gray transparency on the object, no people, no characters";

/* ---------- 透明底专用后缀（gpt-image 系模型侧透明背景）----------
 * 与上面的绿幕后缀**互斥**：绿幕后缀里的 "solid chroma key green background" 会把透明底重新画成绿底，
 * 所以两条路各自有一份后缀，任务同时带两份提示词（见 backgroundVariants），
 * 执行期按「用户开关 + 线路模板能力 + 该线路未被实测否决」挑一份（见 runImageTask）。
 * 措辞只做**正面要求**（isolated subject / fully transparent background / no background elements），
 * 不再拼绿幕那套「排除纯色背景」的词——那类词本意是逼模型画绿幕，与"要透明底"直接冲突。 */
const FIGURE_TRANSPARENT_SUFFIX =
  ", isolated subject, fully transparent background, no background elements, the area behind the character is fully transparent (real alpha channel) with nothing drawn in it, no scenery, no floor, no backdrop, no shadow under the character, keep the silhouette clean and complete against the transparent background, transparent background preserved in the output PNG, character stands centered with the whole figure inside the frame, full body visible from head to feet including shoes, nothing cropped, no half-body framing, no close-up, no waist-up composition";
const ITEM_TRANSPARENT_SUFFIX =
  ", isolated subject, fully transparent background, no background elements, the area around the object is fully transparent (real alpha channel) with nothing drawn in it, no scenery, no floor, no shadow, no reflection, no text, dark and black parts of the object remain fully opaque with their original colors, transparent background preserved in the output PNG";

/** 人物类任务的构图负面词：明确排除半身/裁切/特写，保证立绘全身（三视图同） */
const FIGURE_NEGATIVE =
  "half body, half-body, portrait crop, bust shot, waist-up composition, close-up, cropped head, cropped legs, cropped feet, out of frame, zoomed-in framing";
const FIGURE_KINDS = new Set<ImageTask["kind"]>(["figure", "action", "threeview"]);

/**
 * 透明底模式下必须从负面词里剔除的「排除纯色背景」词。
 *
 * 这些词（DEFAULT_NEGATIVE 里的 black/dark/white/gray/plain/solid color/gradient/empty background）
 * 本意是逼模型画**纯色绿幕**好让色度键抠图，但与"要模型直接产出透明底"直接冲突：
 * 负面词把"纯色背景"整类排除掉，模型就只剩"画点别的东西"这一条路，透明底反而更不稳定。
 */
const TRANSPARENT_CONFLICTING_NEGATIVE =
  /\b(?:black|dark|white|gray|grey|plain|solid\s+color|gradient|empty)\s+background\b/gi;

/** 剔掉与透明底冲突的负面词（纯函数，供单测）：只删上述短语，其余负面词原样保留 */
export function stripTransparentConflictingNegative(negative: string | undefined): string | undefined {
  const raw = (negative ?? "").trim();
  if (!raw) return undefined;
  const cleaned = raw
    .replace(TRANSPARENT_CONFLICTING_NEGATIVE, "")
    .replace(/\s*,\s*(?=,)/g, ", ")
    .replace(/^[\s,]+|[\s,]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || undefined;
}

/** 本次任务的有效负面词 = 全局负面词 +（人物类任务）构图负面词；
 *  透明底模式（transparent=true）下先剔掉与透明底冲突的「排除纯色背景」词。 */
function effectiveNegative(task: ImageTask, negativePrompt: string | undefined, transparent = false): string | undefined {
  const base = transparent ? stripTransparentConflictingNegative(negativePrompt) : negativePrompt?.trim();
  const parts = [base, FIGURE_KINDS.has(task.kind) ? FIGURE_NEGATIVE : ""].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/**
 * 单张素材的 base64 体积上限（**字符数**，含 base64 的 4/3 膨胀）。
 *
 * 量级对齐抠图入口的 `CUTOUT_MAX_INPUT_B64_BYTES`（32MB，见 utils/webRuntime.ts 与 Rust 侧
 * cutout.rs 的 decode_guarded）：32MB base64 ≈ 24MB 图片。合法产物远低于此——
 * 1024² / 1536×1024 的 PNG 通常 1~4MB——所以这个闸门只拦「厂商返回了超规格响应」
 * 这种异常，不会误伤正常出图。
 */
export const MAX_IMAGE_B64_BYTES = 32 * 1024 * 1024;

/**
 * 落盘前的单张素材体积校验（纯函数，供单测）：超限即抛出。
 *
 * 为什么是抛出而不是「记 warn 后照写」：超限的图会被写进 assets.json → 组装 → zip 全链路搬运，
 * 调用方还会在日志里看到"生成成功"，用户根本不知道项目目录里躺着一张几十 MB 的素材。
 * 抛出后由 runImageTask 的调用方按失败项处理（可逐条重试/补图），与「失败项」口径一致。
 * 错误文案里带「图片数据过大」是为了命中 errorClassifier 的**永久错误**正则
 * （见 utils/errorClassifier.ts：这类错误重试多少次都一样，不该再烧一次付费调用）。
 */
export function assertImageSizeWithinLimit(
  dataB64: string,
  task: { id: string; usage?: string },
  maxBytes: number = MAX_IMAGE_B64_BYTES,
): void {
  const size = dataB64.length;
  if (size <= maxBytes) return;
  const mb = (n: number): string => (n / 1048576).toFixed(1);
  throw new Error(
    `图片数据过大（${mb(size)} MB），超过单张上限 ${mb(maxBytes)} MB，已拒绝落盘：${task.usage ?? task.id}`,
  );
}

/** 三视图绿幕背景后缀：三视图同样强制纯绿幕，与立绘/动作保持一致（作抠图与图生图参考）
 * 【发丝/缝隙反阴影加固】与 FIGURE_BG_SUFFIX 同源：禁止发丝间/手指间/衣缝间体积阴影。 */
const THREEVIEW_GREEN_SUFFIX =
  ", three-view character reference sheet, front view / side view / back view, neutral standing pose, calm expression, full body visible, solid chroma key green #00FF00 background filling 100% of every exposed area including all gaps between hair strands, between fingers, between clothing folds, and around every body contour edge, the background in these gaps is the exact same pure #00FF00 green, absolutely no volumetric shadow, no self-shadow, no depth darkening, no ambient occlusion, no contact shadow on the background, on a solid chroma key green background, the background is pure #00FF00 green, completely uniform flat color filling 100% of the background area, every pixel of the background area is exactly the same green, no gradient, no pattern, no texture, no other colors, no white, no black, no gray, no shadow";

/** 三视图/角色基准图的透明底版后缀（与 THREEVIEW_GREEN_SUFFIX 互斥，见 FIGURE_TRANSPARENT_SUFFIX 的说明） */
const THREEVIEW_TRANSPARENT_SUFFIX =
  ", three-view character reference sheet, front view / side view / back view, neutral standing pose, calm expression, full body visible, isolated subject, fully transparent background, no background elements, the area behind the character is fully transparent (real alpha channel) with nothing drawn in it, no scenery, no floor, no backdrop, no shadow, transparent background preserved in the output PNG";

// 风格锚点：一张纯场景/无人物的画风基准图，后续所有背景/CG 以它做参考图，强制全项目同一画风
const ANCHOR_PROMPT =
  "anime background scenery, a serene countryside valley at golden hour with distant mountains and a small village, soft lighting, cinematic wide shot, no people, no text";

/** 图生图一致性提示：要求与参考图保持同一角色/服装/配色/画风/维度，且全身构图 */
const REF_HINT =
  ", exactly match the reference image: same character, same hair and eye color, same clothing and colors, same art style, same proportions, front-facing full body";

/** 三视图基于角色参考图生成：以参考图为基准，输出正/侧/背三视图设定图（背景由 THREEVIEW_GREEN_SUFFIX 统一附加） */
const THREEVIEW_REF_HINT =
  ", based on the reference image: keep the exact same character (hair, eyes, clothing, colors, proportions, art style), generate a clean three-view character sheet";

/**
 * 图片小说的「角色基准图」后缀（仅 imageOnly 模式用它替代三视图）：
 * 官方一致性两步法的第 ① 步是"为每个角色生成**一张**可复用的角色参考图"，逐帧再用 images.edit 带它出图。
 * 旧实现给分镜喂的是三视图转面稿（一张图里三个视角并排），图生图模型会连版式一起学，
 * 于是分镜被画成设定稿（线上实测产物）。所以图片小说的基准图改成**单人正视全身**：
 * ① 版式干净，不会把"三视图"传染给分镜；② 正是 edit 端点最吃的输入形态；③ 张数不变、不额外计费。
 * 绿幕底与三视图保持一致（同一套抠图/引用链路，imageOnly 下不做抠图，仅作参考图输入）。
 */
const CHARACTER_BASELINE_SUFFIX =
  ", single character reference portrait, one character only, front view facing the viewer, neutral standing pose, calm neutral expression, "
  + "full body visible from head to feet, centered with the whole figure inside the frame, plain uncluttered composition, "
  + "no other characters, no panels, no multiple views, no inset close-ups, no text, no labels, no watermark, "
  + "on a solid chroma key green #00FF00 background filling 100% of every exposed area including all gaps between hair strands, between fingers, between clothing folds, and around every body contour edge, "
  + "the background is the exact same pure #00FF00 green, absolutely no volumetric shadow, no self-shadow, no ambient occlusion, no contact shadow on the background, "
  + "the background is pure #00FF00 green, completely uniform flat color filling 100% of the background area, every pixel of the background area is exactly the same green, "
  + "no gradient, no pattern, no texture, no other colors, no white, no black, no gray, no shadow";

/** 角色基准图基于用户参考图生成时的措辞（与 THREEVIEW_REF_HINT 同口径，只是产物是单人正视全身） */
const CHARACTER_BASELINE_REF_HINT =
  ", based on the reference image: keep the exact same character (hair, eyes, clothing, colors, proportions, art style), single front-facing full-body character reference portrait";

/** 角色基准图的透明底版后缀（图片小说基准图同样带绿幕，见 CHARACTER_BASELINE_SUFFIX） */
const CHARACTER_BASELINE_TRANSPARENT_SUFFIX =
  ", single character reference portrait, one character only, front view facing the viewer, neutral standing pose, calm neutral expression, "
  + "full body visible from head to feet, centered with the whole figure inside the frame, plain uncluttered composition, "
  + "no other characters, no panels, no multiple views, no inset close-ups, no text, no labels, no watermark, "
  + "isolated subject, fully transparent background, no background elements, "
  + "the area behind the character is fully transparent (real alpha channel) with nothing drawn in it, "
  + "no scenery, no floor, no backdrop, no shadow, transparent background preserved in the output PNG";

/**
 * 同一条提示词的**两份**背景变体：绿幕版（默认）与透明底版。
 *
 * 为什么两份都挂在任务上而不是执行期现拼：提示词在 buildImageTasks 里构建，而
 * 「是否走透明底」要等执行期才知道（依赖当前图像线路的模板能力 + 用户开关 + 该线路是否已被实测否决），
 * buildImageTasks 是纯函数、拿不到 cfg。两份都带上，runImageTask 挑一份即可，
 * 既不用在执行期做字符串手术，也保证绿幕路径逐字不变（存量缓存/行为零影响）。
 */
function backgroundVariants(
  base: string,
  greenSuffix: string,
  transparentSuffix: string,
): Pick<ImageTask, "prompt" | "transparentPrompt"> {
  return { prompt: base + greenSuffix, transparentPrompt: base + transparentSuffix };
}

/** 背景/CG 风格锚定提示：参考图为画风基准，内容必须全新 */
const STYLE_ANCHOR_HINT =
  ", same exact art style, line rendering, color palette, lighting and texture quality as the reference image, but an entirely different scene with different content";

/** 背景任务的最终约束：只生成可叠加立绘的环境底图，禁止人物主体污染。 */
const BACKGROUND_EMPTY_SUFFIX =
  ", environment-only background plate for a visual-novel scene, no people, no person, no characters, no human figure, no faces, no portrait, no foreground subject, no humanoid silhouette, no body parts, no statues, no mannequins, no text";

/** 对 style 参考图的描述做人物特征过滤：保留纯风格要素，去除人物相关词 */
const STYLE_FILTER_WORDS =
  /\b(hair|eyes|eye|face|skin|body|outfit|uniform|dress|skirt|shirt|coat|jacket|shoes|ribbon|bow\s*tie|girl|boy|woman|man|female|male|teen|character|person|people|student|blazer|blouse|stockings|socks)\b/gi;

function filterStyleOnlyFromDescription(description: string): string {
  const filtered = description.replace(STYLE_FILTER_WORDS, "").replace(/\s{2,}/g, " ").trim();
  return filtered || description;
}

function inlineIdentityReference(rawImage: string): ImageReference {
  return {
    role: "identity",
    dataB64: rawImage,
    mime: imageMimeForBase64(rawImage),
    required: true,
  };
}

function styleSuffix(style?: string): string {
  const s = (style ?? "").trim();
  if (!s) return `, ${DEFAULT_STYLE}`;
  return `, ${s.replace(/[,，。.]+$/, "")}, ${STYLE_HINT}`;
}

/** 从立绘 prompt 兜底推导三视图 prompt 主体（不含背景，背景由 THREEVIEW_GREEN_SUFFIX 统一附加） */
function threeViewFallback(imagePrompt: string): string {
  const clean = stripBackground(imagePrompt)
    .replace(/standing pose[^,]*/gi, "")
    .replace(/clean illustration[^,]*/gi, "")
    .replace(/[,，\s]+$/, "");
  return `${clean}, three-view character reference sheet, front view / side view / back view, neutral standing pose, calm expression, full body visible`;
}

/**
 * 剥掉 prompt 里所有"背景/底色"短句，避免 LLM 之前生成的 `plain solid <色> background` /
 * `plain white background` 等与绿幕后缀打架，导致 AI 按旧色画底色。
 * 覆盖中英文常见写法（"plain * background"、"solid * background"、"纯色背景" 等）。
 * 只去掉含 "background" / "底色" / "背景" 的子句，不动人物描述。
 */
export function stripBackground(prompt: string): string {
  if (!prompt) return "";
  return prompt
    .replace(/[,，;；]\s*(?:plain|solid|uniform|clean|simple|empty|white|black|grey|gray|light|dark|deep|pale|bright|vibrant|soft|warm|cool|saturated|muted|pastel|chrome|chroma\s*key|studio|gradient)\s+[^,，;；]*?\b(background|backdrop|wallpaper|scene|setting)\b[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*[^,，;；]*?(plain\s+solid\s+\w+\s+background|plain\s+white\s+background|plain\s+light\s+background|plain\s+dark\s+background|solid\s+color\s+background|solid\s+chroma\s+key\s+green\s+background|clean\s+light\s+gray\s+background|clean\s+white\s+background|empty\s+background|gradient\s+background)[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*(?:white|plain|solid|clean|simple|uniform|light|dark|gray|grey|black|colored|color|transparent)\s*(?:colored\s+)?(?:background|backdrop|wall)\b[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*(?:on|against|in front of)\s+(?:a\s+)?(?:plain|solid|clean|white|black|grey|gray|light|dark)\s*(?:colored\s+)?(?:background|backdrop|wall)\b[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*(?:studio|green|green\s+screen)\s*(?:screen\s*)?(?:background|backdrop)\b[^,，;；]*/gi, "")
    // centered on a light gray background / on a plain background（不带逗号前缀也剥掉，否则与绿幕后缀冲突）
    .replace(/(?:centered|centred|centering|sitting|standing|placed|set)\s+on\s+(?:a\s+)?(?:plain|solid|clean|simple|empty|uniform|colored|white|black|grey|gray|light|dark|deep|vivid|soft|pale|bright|blue|green|red|pink)\s*(?:[\w-]+\s+){0,3}?(?:background|backdrop|wall)\b[^,，;；]*/gi, "")
    .replace(/\bon\s+(?:a\s+)?(?:plain|solid|clean|simple|empty|uniform|colored|white|black|grey|gray|light|dark|deep|vivid|soft|pale|bright|blue|green|red|pink)\s*(?:[\w-]+\s+){0,3}?(?:background|backdrop|wall)\b[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*[^,，;；]*?(纯色背景|纯绿背景|纯白背景|纯灰背景|单一背景|平面背景|干净背景|绿幕背景|白色背景|黑色背景|灰色背景|浅色背景|深色背景|素色背景|纯底色)[^,，;；]*/gi, "")
    .replace(/background\s+with[^,，;；]*/gi, "")
    .replace(/[,，;；]\s*[,，;；]+/g, ",")
    .replace(/[,，;；\s]+$/, "")
    .trim();
}

/* ==================== 分镜（kind:"shot"）提示词硬约束 + 人物一致性 ====================
 *
 * 线上问题（图片小说/纯图片模式实测）：分镜被画成「角色设定稿」（左立绘+右三视图+脸部特写+配色圆点），
 * 且同一角色在不同分镜里脸型/发色/服装明显不同。两条根因：
 *  ① shot.prompt 由剧本 LLM 自由撰写，没有「单幅场景插画」的硬约束与负面约束，模型按"设定图"理解就画设定稿；
 *  ② 人物一致性只靠"参考图"一个杠杆：参考图缺失时静默纯文生图，每张各画各的。
 *     官方 GPT Image 提示指南给的是两步法——先生成一张可复用的角色参考图，之后每张插画用 images.edit
 *     把该参考图作为输入，并在提示词里**重复**角色的固定外貌描述
 *     （https://developers.openai.com/api/docs/guides/image-prompting 「Keep a character consistent」：
 *      "Repeat the appearance constraints" / "Same facial features, proportions, and color palette" /
 *      "Do not redesign the character"；两步法示例见
 *      https://developers.openai.com/cookbook/examples/multimodal/image-gen-models-prompting-guide
 *      「Children's Book Art with Character Consistency (multi-image workflow)」：
 *      先生成参考图，再 client.images.edit(image=[参考图], prompt=...) 逐帧续画）。
 *     所以这里同时做三件事：提示词重复外貌约束（不依赖参考图也生效）+ 参考图走 edit 端点（依赖参考图时更强）+
 *     无参考图时显式告警（不再静默纯文生图）。
 */

/** 会把「整幅分镜插画」诱变成「角色设定稿」的措辞：短语级删除，命中即从 shot.prompt 里抹掉。
 *  只删这些词本身（如 "character sheet" / "三视图" / "配色板"），不碰同子句里的剧情描述。 */
const CHARACTER_SHEET_PHRASES: RegExp[] = [
  /\bthree[\s-]?views?\b/gi,
  /\bturn[\s-]?arounds?\b/gi,
  /\bcharacter\s+(?:design\s+|reference\s+|model\s+|style\s+)?(?:sheets?|boards?|charts?|profiles?|specs?)\b/gi,
  /\breference\s+sheets?\b/gi,
  /\bmodel\s+sheets?\b/gi,
  /\bdesign\s+sheets?\b/gi,
  /\bexpression\s+sheets?\b/gi,
  /\bcolor\s+(?:chart|swatches?|palette\s+chart)\b/gi,
  /\bexploded\s+views?\b/gi,
  /\bmulti[\s-]?panel\b/gi,
  /\bmultiple\s+(?:views|panels|vignettes|character\s+poses)\b/gi,
  /\bsplit[\s-]?screen\b/gi,
  /\bfront\s*,?\s*side\s*,?\s*(?:and\s*)?back\s+views?\b/gi,
  /\b(?:front|side|back)\s+views?\s*\/\s*(?:front|side|back)\s+views?\b/gi,
  /三视图|三视圖|三面图/g,
  // 「正/侧/背」整段都可能不带"视图"三字（LLM 常写「正侧背」），视图部分必须可省，否则会留下残句
  /正[侧側]背(?:三)?(?:[视視][图圖]?)?/g,
  // 只在「设定/设计/参考 + 卡/稿/图/表/板」组合时删：单说"角色卡"可能是剧情道具（手里拿着一张角色卡），不能误伤
  /(?:角色|人物)(?:设定|設定|设计|設計|参考|參考)(?:卡|稿|图|圖|表|板)?/g,
  /(?:设定|設定|设计|設計)(?:稿|图|圖|表|板|册)/g,
  /配色(?:板|表|卡|圆点|圓點)|色卡/g,
  /多格(?:拼图|画面|畫面|分镜|漫畫)|拼图|拼圖/g,
  /转面图|轉面圖/g,
  /(?:鞋子|鞋|背包|配饰|配飾|服装|服裝)(?:分解|拆解)(?:[图圖]|表)?/g,
];

/** 子句里至少要有一点实质内容（字母/数字/中日韩文字）才算保留：否则删完措辞会留下 ":" "-" 这类残渣 */
const HAS_MEANINGFUL_TEXT = /[A-Za-z0-9\u3040-\u30ff\u4e00-\u9fff]/;

/** 短语删完后仍带这些结构词的子句整条丢弃（避免留下 "front view" 之类半截残句诱发设定稿布局） */
const CHARACTER_SHEET_STRUCTURE =
  /\b(?:front|side|back)\s+views?\b|\bpanels?\b|\bgrid\b|\b\d+\s*(?:poses?|views?|angles?)\b|\bclose[\s-]?ups?\s+of\s+the\s+(?:face|character|head)\b|\bcolor\s+(?:chart|swatches?)\b|\bexpression\s+grid\b/i;

/**
 * 剥掉提示词里会诱发「角色设定稿」的措辞（纯函数，单测直接覆盖）：
 * ① 短语级删除上述措辞；② 剩余子句若仍是设定稿结构，整条丢掉。
 * 正常剧情描述（人物/场景/动作/光线）不在删除范围内，原样保留。
 */
export function stripCharacterSheetWording(prompt: string): string {
  if (!prompt) return "";
  const phrasesRemoved = CHARACTER_SHEET_PHRASES.reduce((acc, re) => acc.replace(re, " "), prompt);
  const kept = phrasesRemoved
    .split(/[,，;；\n]/)
    .map((clause) => clause.replace(/\s{2,}/g, " ").trim())
    .filter((clause) => clause && HAS_MEANINGFUL_TEXT.test(clause) && !CHARACTER_SHEET_STRUCTURE.test(clause))
    .join(", ");
  const normalized = kept.replace(/[,，;；\s]+$/, "").trim();
  // 极端情况：整段都被判为设定稿结构 → 至少保留"删掉设定稿措辞后"的文本，不要返回空提示词
  return normalized || phrasesRemoved.replace(/\s{2,}/g, " ").replace(/[,，;；\s]+$/, "").trim();
}

/** fitImagePrompt 识别的分镜硬约束段起始标记（压缩超长提示词时该段必须整段保留） */
const SHOT_ILLUSTRATION_MARKER = ", single scene illustration";

/** fitImagePrompt 识别的外貌锁定段起始标记（排在硬约束段之前，压缩时一起保留） */
const SHOT_APPEARANCE_LOCK_PREFIX = ", character appearance lock (must stay identical in every shot):";

/** 分镜（kind:"shot"）的最终硬约束（纯函数）：只作用于分镜，立绘/三视图/物品不受影响。
 *  明确「单幅整屏插画」并逐项排除设定稿特征（多视图/多格/配色板/分解图/文字水印）与绿幕平底。 */
export function shotConsistencySuffix(): string {
  return `${SHOT_ILLUSTRATION_MARKER}, one single full-frame story illustration of the described moment filling the whole canvas, `
    + "not a character reference sheet and not a design document: no three-view or turnaround layout, no front/side/back view row, "
    + "no multi-panel or grid or comic layout, no split screen, no character stats or data panel, no color palette chart, no color swatches, "
    + "no facial close-up insets, no expression grid, no costume or prop breakdown, never render character card information as picture content, "
    + "no text, no letters, no captions, no watermark, no signature, no logo, no UI elements, "
    + "the background is the described scene environment with real depth, perspective and lighting (no flat solid-color backdrop, no chroma key green screen, no white void), "
    + "16:9 widescreen composition, single cohesive anime illustration";
}

/** 角色固定外貌锚点（纯函数）：优先用角色卡的 imagePrompt（英文标准外貌描述），
 *  缺省时退回 appearance + clothing；统一剥掉绿幕/设定稿措辞，只留"这个角色长什么样"。 */
export function characterAppearanceAnchor(card: CharacterCard): string {
  const base = (card.imagePrompt || "").trim() || [card.appearance, card.clothing].filter((s) => s && s.trim()).join(", ");
  return stripBackground(stripCharacterSheetWording(base)).replace(/[,，;；\s]+$/, "").trim();
}

/** 分镜里重复一遍每个出场角色的固定外貌（官方指南要求 "Repeat the appearance constraints"）：
 *  参考图在不在都生效——参考图缺失/线路不支持图生图时，这段文字是唯一还能锁住人物的杠杆。
 *  刻意不写角色名：提示词里出现名字会诱发模型把名字当成画面文字渲染。 */
export function shotAppearanceLock(characters: CharacterCard[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const card of characters) {
    const anchor = characterAppearanceAnchor(card);
    if (!anchor || seen.has(anchor)) continue;
    seen.add(anchor);
    parts.push(anchor);
  }
  return parts.length ? `${SHOT_APPEARANCE_LOCK_PREFIX} ${parts.join("; ")}` : "";
}

/** 场景类插画最终提示词的共用实现（分镜 kind:"shot" 与立绘版 CG kind:"cg" 同一套）：
 *  剧情描述 + 画风 + 外貌锁定段 + 单幅插画硬约束。
 *  顺序有意为之：外貌锁定与硬约束都排在尾部，fitImagePrompt 压缩超长提示词时会优先保住这两段。 */
function buildSceneIllustrationPrompt(scenePrompt: string, style: string, characters: CharacterCard[]): string {
  return [stripCharacterSheetWording(scenePrompt), style, shotAppearanceLock(characters), shotConsistencySuffix()]
    .filter((part) => part && part.trim())
    .join("");
}

/** 分镜最终提示词（纯函数）：剧情描述 + 画风 + 外貌锁定段 + 单幅插画硬约束。
 *  顺序有意为之：外貌锁定与硬约束都排在尾部，fitImagePrompt 压缩超长提示词时会优先保住这两段。 */
export function buildShotPrompt(shotPrompt: string, style: string, characters: CharacterCard[]): string {
  return buildSceneIllustrationPrompt(shotPrompt, style, characters);
}

/** 立绘版 CG 最终提示词（纯函数）：与 buildShotPrompt 同一套外貌锁定 + 反设定稿硬约束。
 *  调用方把风格锚点提示并入 style 段传入（如 `style + STYLE_ANCHOR_HINT`），此处不再单独处理锚点。 */
export function buildCgPrompt(cgPrompt: string, style: string, characters: CharacterCard[]): string {
  return buildSceneIllustrationPrompt(cgPrompt, style, characters);
}

/** 场景类插画走 images.edit 时的共用指令（纯函数）：参考图只作身份基准，画面内容全新。
 *  官方两步法的第 ② 步措辞：把身份约束与"不要重新设计角色"显式重复一遍。 */
function sceneIllustrationEditPrompt(task: ImageTask): string {
  return [
    "Draw a brand new scene illustration that follows the scene description below; use the reference image only as the identity reference for the character(s) in it.",
    "Character consistency, highest priority: the same character as the reference image — same facial features, same face shape, same hairstyle and hair color, same eye color, same skin tone, same facial proportions, same outfit, same accessories, same color palette. Do not redesign the character. Do not reuse the reference image's pose, framing, plain or green-screen backdrop.",
    task.prompt,
  ].join(" ");
}

/** 分镜走 images.edit 时的指令（纯函数）：参考图只作身份基准，画面内容全新。
 *  官方两步法的第 ② 步措辞：把身份约束与"不要重新设计角色"显式重复一遍。 */
export function shotEditPrompt(task: ImageTask): string {
  return sceneIllustrationEditPrompt(task);
}

/** 立绘版 CG 走 images.edit 时的指令（纯函数）：与 shotEditPrompt 共用同一实现。 */
export function sceneEditPrompt(task: ImageTask): string {
  return sceneIllustrationEditPrompt(task);
}

const SAFE_REWRITE_SYSTEM = `你是 AI 绘图提示词安全改写器。图像模型因提示词疑似涉及裸露/色情/情色/未成年等内容返回审查拒绝。
任务：在保持角色身份、服装款式、姿态、画风、构图完全一致的前提下，把提示词改写成可安全通过审查的版本。
规则：
1. 只输出改写后的提示词正文，不要任何解释。
2. 删除/替换可能触发审查的敏感描述（裸露、紧身暴露、性暗示、未成年、撩拨等），改为保守、健康、全年龄的表述。
3. 保留：发型/瞳色/五官/体型/服装颜色/款式/配饰/姿态/表情/画风关键词/背景约束（含 chroma key green）。
4. 保持英文（若原文是英文则输出英文）。
5. 若提示词已安全无需改动，原样返回。`;

/**
 * 用文本 LLM 把提示词改写成「可安全通过图像审查」的版本（内容审查报错时调用）。
 * 失败返回 null，由调用方兜底（用规则改写或放弃重试）。
 */
async function safeRewritePrompt(cfg: ApiConfig, prompt: string): Promise<string | null> {
  try {
    const r = await chatCompletion(
      cfg,
      [
        { role: "system", content: SAFE_REWRITE_SYSTEM },
        { role: "user", content: `待改写的绘图提示词：\n${prompt}` },
      ],
      { maxTokens: 1500, temperature: 0.2 },
    );
    const rewritten = (r.content || "").trim();
    return rewritten || null;
  } catch {
    return null;
  }
}

/**
 * 背景「同一地点」的归并键（纯函数，只看场景自身）。
 *
 * LLM 常把场景 id 写进 location（实测某项目 502 个场景里 234 个如此，如 `satoru_apartment_3`），
 * 同一间公寓因此同时以 `satoru_apartment`、`satoru_apartment_3`、"聪的一室一厅公寓"三种标签出现。
 * 这里只做**场景自身**能定的归并：去掉 id 尾部的 _数字 后缀与 ch<章>_ 前缀；
 * 不查场景卡（章节灯/单章补缺只拿到部分卡片，查卡会让两条路径算出不同的键）。
 */
function backgroundLocationKey(scene: { id: string; location?: string }): string {
  const raw = (scene.location || "").trim();
  // 纯 id 形态（含 LLM 把 id 当 location 写的情况）：剥掉 _数字 后缀与章前缀，归并到同一地点
  if (raw && /^[a-z0-9_]+$/i.test(raw)) return raw.replace(/_\d+$/, "").replace(/^ch\d+_/, "");
  if (raw) return raw;
  return (scene.id || "").replace(/_\d+$/, "").replace(/^ch\d+_/, "");
}

/* ---------- #1580：背景复用分桶（地点 × 昼夜 × 天气） ---------- */

/** 昼夜桶；unspecified = 场景文案里没有可判定的时间线索（不猜，单独成桶） */
type BackgroundTimeOfDay = "morning" | "day" | "dusk" | "night" | "unspecified";
/** 天气桶；clear 兜底（含"没写天气"） */
type BackgroundWeather = "clear" | "rain" | "snow";

/**
 * 昼夜判定（纯函数，只看场景自身的 time/atmosphere/bgPrompt）。
 *
 * 为什么从文案里判而不是让 LLM 输出新字段：剧本缓存键含提示词指纹，改剧本 prompt 会让
 * 存量项目 30 章剧本缓存全部作废、必须重跑（真金白银 + 几十分钟）。这里从既有字段推断，
 * 存量项目**零成本**立即生效；新项目将来若要加显式字段，也只需在本函数里优先读它。
 *
 * 优先级 night > dusk > morning > day：一条文案同时出现「深夜」「傍晚」时按更具体的夜间处理
 * （实测 time 字段形如「夏夜深夜」「同日傍晚」「深夜，接近凌晨三点」）。
 * 注意**不匹配裸「日」**：time 里大量「3月3日」会被误判成白天。
 *
 * 【大小写】英文线索一律带 `i` 标志：bgPrompt 由 LLM 生成，首字母大写的
 * "Night" / "Dusk" / "Morning" / "Rain" / "Snow" 极常见，旧实现（无 i）把它们全部漏掉——
 * 实测「Anime-style apartment at Night」判成 unspecified、「rainy Night」的 Night 也判不出来，
 * 于是同一地点白天/夜里/雨雪天共用一张背景（复用反而成了串图）。
 *
 * 【入夜前 ≠ 夜间】中文「入夜」在旧实现里直接落 night，而「入夜前」的语义是**天还没黑**（黄昏），
 * 于是黄昏场景被塞进夜间桶、和真正的深夜共用一张图。现在只有「入夜前 / 入夜之前」判 dusk，
 * 裸「入夜」（天刚黑）仍是 night。
 *
 * 词表刻意保守：「dark/dim」这类**同时能形容白天室内**的形容词不入表（"a dim classroom" 是白天），
 * 宁可落 unspecified（多出一张，不串图）也不把白天误判成夜里。
 */
const TOD_RULES: { key: BackgroundTimeOfDay; re: RegExp }[] = [
  {
    key: "night",
    // 「入夜前 / 入夜之前」的语义是**天还没黑**（黄昏），故交给下面 dusk 桶：
    // 这两个写法用带边界的前瞻挡掉，裸「入夜」（天刚黑）仍是 night。
    // 裸「夜」用 `(?<!入|幕)夜(?!…|前|之)` 兜其余含「夜」的写法（一夜未眠/今夜/长夜/雨夜…）——
    // 前瞻**必须**同时挡住「前/之」，否则「入夜前」会在第二个字符上被裸「夜」抢走判成夜间；
    // 前瞻之后不再让裸「夜」重复匹配已单列的固定词（晚/里/色/间/空/深）。
    re: /\b(night|nighttime|nightfall|midnight|moonlit|moonlight|moonless|starry|starlit|lamplight|lantern|streetlight|city\s*lights)\b|深夜|午夜|半夜|凌晨|夜晚|夜里|夜色|夜间|彻夜|月光|星空|(?<!入)入夜(?!前|之前)|(?<!入|幕)夜(?!晚|里|色|间|空|深|前|之)|灯火|灯下/iu,
  },
  {
    key: "dusk",
    re: /\b(dusk|twilight|sunset|sundown|evening|golden\s*hour|nightfall)\b|傍晚|黄昏|日落|夕照|夕阳|日暮|向晚|薄暮|暮色|余晖|入夜|夜幕/iu,
  },
  { key: "morning", re: /\b(morning|dawn|sunrise|daybreak|sunup)\b|清晨|早晨|早上|一早|黎明|拂晓|破晓|晨曦|上午/iu },
  {
    key: "day",
    re: /\b(daytime|daylight|afternoon|midday|noon|sunny|sunlit|sunlight|bright)\b|白天|正午|中午|午后|下午|日间|晴朗|阳光/iu,
  },
];

/** 天气判定（纯函数）：雨/雪各自成桶，其余（含没写）归 clear。
 *  刻意**不把 winter/冬**当雪：那是季节不是天气，"冬末初春"的室内场景没有雪。
 *  同 TOD_RULES 一律带 `i`（"Rain" / "Snow" / "Snowy" 由 LLM 生成时首字母大写极常见）。
 *  注意 `\brain\b` 匹配不到 "rainy"（词尾边界），故把 -y/-ing 派生词一并列出。 */
const WEATHER_RULES: { key: BackgroundWeather; re: RegExp }[] = [
  {
    key: "rain",
    re: /\b(rain|rainy|raining|rainfall|downpour|drizzle|storm|stormy|shower|thunderstorm|wet)\b|雨|雷雨|暴雨|阴雨|小雨|大雨|阵雨/iu,
  },
  { key: "snow", re: /\b(snow|snowy|snowing|snowfall|blizzard|sleet|hail)\b|雪|积雪|风雪|飘雪|大雪|暴雪/iu },
];

/** 场景的昼夜桶（纯函数；同一场景任何调用方结果一致） */
export function backgroundTimeOfDay(scene: { id: string; location?: string; time?: string; atmosphere?: string; bgPrompt?: string }): BackgroundTimeOfDay {
  const text = `${scene.bgPrompt || ""} ${scene.atmosphere || ""} ${scene.time || ""}`;
  for (const rule of TOD_RULES) if (rule.re.test(text)) return rule.key;
  return "unspecified";
}

/** 场景的天气桶（纯函数） */
export function backgroundWeather(scene: { id: string; location?: string; time?: string; atmosphere?: string; bgPrompt?: string }): BackgroundWeather {
  const text = `${scene.bgPrompt || ""} ${scene.atmosphere || ""} ${scene.time || ""}`;
  for (const rule of WEATHER_RULES) if (rule.re.test(text)) return rule.key;
  return "clear";
}

/**
 * 背景复用的**桶键**（纯函数，只吃场景自身字段）——同键即同一张图。
 *
 * off 时返回地点键（仅用于日志，不参与复用）；location/locationTime/locationTimeWeather
 * 逐级细分。键里不含章号、不含场景序号、不含"本次传了哪些章节"：单章构建与整本构建必然一致。
 */
export function backgroundBucketKey(
  scene: { id: string; location?: string; time?: string; atmosphere?: string; bgPrompt?: string },
  mode: BackgroundReuseMode,
): string {
  const loc = backgroundLocationKey(scene);
  if (mode === "off" || mode === "location") return loc;
  const parts = [loc, backgroundTimeOfDay(scene)];
  if (mode === "locationTimeWeather") parts.push(backgroundWeather(scene));
  return parts.join("|");
}

/**
 * 背景文件名（纯函数）：**由桶键决定，与"哪个场景当代表"无关**。
 *
 * 这一点是复用能省钱的前提：同一桶无论由第一章还是第 24 章的场景代表，文件名与种子都一样，
 * 于是「先跑单章、再跑全书」不会各画一张、也不会互相覆盖。
 *
 * 非 ASCII 地点（LLM 常把 location 写成中文，如「聪的一室一厅公寓」）不能直接 sanitize：
 * 每个汉字都会变成一个下划线，两个字数相同的中文地点会撞成同一个文件（见 #1547 的同一族问题）。
 * 故沿用 ids.ts 的约定：非 ASCII → `loc_<stableHash>`，同一输入跨运行稳定且不碰撞。
 */
export function backgroundBucketFileName(
  scene: { id: string; location?: string; time?: string; atmosphere?: string; bgPrompt?: string },
  mode: BackgroundReuseMode,
): string {
  if (mode === "off") return `bg_${sanitizeId(scene.id)}.png`;
  const loc = backgroundLocationKey(scene);
  const slug = /^[A-Za-z0-9_-]+$/.test(loc) ? loc.slice(0, 48) : `loc_${stableHash(loc)}`;
  const parts = [slug];
  if (mode !== "location") parts.push(backgroundTimeOfDay(scene));
  if (mode === "locationTimeWeather") parts.push(backgroundWeather(scene));
  return `bg_${parts.join("_")}.png`;
}

/**
 * 本章实际要出图的背景场景 + 被裁掉的数量。
 *
 * 口径：**每个地点在本章内最多 `perLocation` 张**（0=不限）。为什么按章而不是全书——
 * 章节灯与单章补缺只拿得到一章，按全书统计会让"整本构建"和"单章构建"算出不同清单，
 * 正是 #1521 那族 bug（单章永远凑不齐成品、反复计费）的复现条件。
 * 实测某 30 章项目：502 张背景里同一间公寓 79 张、一个"秘密写作据点"单章内 21 张。
 */
export function selectBackgroundScenes(
  chapter: ChapterScript,
  perLocation: number,
  reuse: BackgroundReuseMode = "off",
): { scenes: ChapterScript["scenes"]; skipped: number } {
  // #1580：开了背景复用后，「每章同地点上限」必须整体失效——它当初就是为"同一间房被画 79 次"
  // 打的补丁，而复用已经从根上消除重复；继续叠加只会把昼夜/天气差分也裁掉，
  // 更糟的是：被裁掉的场景没有映射，会退回"沿用上一张背景"（夜里显示白天的图）。
  // 这里返回**本章全部场景**：保留集口径随之变宽，剪枝/清理才不会把复用文件当孤儿删掉。
  if (reuse !== "off") return { scenes: chapter.scenes ?? [], skipped: 0 };
  if (!(perLocation > 0)) return { scenes: chapter.scenes ?? [], skipped: 0 };
  const seen = new Map<string, number>();
  const scenes: ChapterScript["scenes"] = [];
  let skipped = 0;
  for (const scene of chapter.scenes ?? []) {
    const key = backgroundLocationKey(scene);
    const used = seen.get(key) ?? 0;
    if (used >= perLocation) {
      skipped++;
      continue;
    }
    seen.set(key, used + 1);
    scenes.push(scene);
  }
  return { scenes, skipped };
}

interface BuildImageTaskOptions {
  cgPerChapter?: number;
  maxPerChapter?: number;
  figureEmotions?: boolean;
  /** 人物图详细度：core=标准5表情＋无服装差分（省图）；full=AI全量表情＋服装＋动作（默认） */
  detail?: FigureDetail;
  style?: string;
  feedback?: string;
  /** 生成角色三视图（作后续立绘/表情/动作的图生图参考） */
  threeView?: boolean;
  /** 基于三视图生成角色动作立绘 */
  actions?: boolean;
  /**
   * 每个角色的动作立绘数量上限；0 = 调用方不额外限制（手动重生成/补缺覆盖全部）。
   * 缺省不传时：有剧本使用记录 → 按用量降序取到档位预算（主要角色 5）；无记录 → 卡面前 2 个。
   */
  maxActionsPerCharacter?: number;
  /**
   * 同一地点在**单章内**的背景图上限（0/缺省 = 不限）。
   * 实测 502 张背景里同一间公寓被画了 79 次（每个场景实例一条独一无二的氛围）；
   * 口径按章计，保证「整本构建」与「单章构建（章节灯/单章补缺）」算出同一份任务清单。
   */
  backgroundsPerLocation?: number;
  /**
   * 背景复用口径（#1580，缺省 DEFAULT_BACKGROUND_REUSE=地点×昼夜×天气）：同桶场景共用一张图。
   * 缺省刻意与项目默认值一致——任何调用方忘了传也拿到同一份清单，不会复现 #1521
   * （两处口径不同 → 单章永远凑不齐、反复计费）。要旧行为请显式传 "off"。
   */
  backgroundReuse?: BackgroundReuseMode;
  /** 确定性种子基数：为每个任务分配 baseSeed+i 的固定种子（同一项目重跑结果稳定） */
  baseSeed?: number;
  /** 风格锚点：先生成画风基准图，背景/CG 以其为参考图统一画风 */
  styleAnchor?: boolean;
  /**
   * 章节过滤：只为这些章节（ChapterScript.chapter，0-based 连续编号）构建背景/CG 任务。
   * 锚点/三视图/立绘/动作/物品是全项目级任务，不受影响（命中缓存直接复用，且情绪/动作 passes 需要立绘引用）。
   */
  chapterIndexes?: Set<number>;
  /**
   * 视觉模式（#806/#809）：sprite=立绘版（默认）；imageOnly=图片小说——
   * 只产出「角色基准图（identity 参考，仅为有分镜的角色）＋ 每场景分镜（kind:"shot"）＋（可选）物品图」，
   * 不产出立绘/表情/动作/服装差分，也不做抠图（透明需求由渲染侧规避）。
   */
  mode?: "sprite" | "imageOnly";
  /** 图片小说：每场景分镜张数上限（0=不限；提示词侧已按用户旋钮约束，这里兜底裁剪并告警） */
  shotsPerScene?: number;
  /** 图片小说：每章分镜总量上限（0=不限；超出按顺序裁剪并告警，不允许静默丢弃） */
  shotsPerChapter?: number;
  /** 图片小说：全局分镜总量/预算上限（0=不限；到达上限停止派发新任务，已生成产物保留） */
  shotsTotal?: number;
  /** 图片小说：是否生成物品图（默认 false，与 #814 的「图片必须含角色」口径一致）
   *  注意：#1099 起 imageOnly 模式一律跳过物品图（渲染端不展示物品图标），该开关只在立绘版生效 */
  includeItems?: boolean;
  /**
   * 图片小说：characters 为空的分镜是否允许**场景级推断**兜底身份（默认 "none"=不推断）。
   * "scene" 会把「同场景其它分镜声明的角色 ＋ 场景台词说话人」当作该分镜的参考图/外貌锁定来源。
   *
   * 默认关闭是有实测依据的（详见 resolveShotCharacters 注释）：空 characters 的分镜里
   * 绝大多数是真正的无人物空镜（全景/外景/桌面），无条件兜底等于把主角的脸硬塞进空镜。
   * 确认自己的项目里"漏标"多于"本来就无人"时再显式打开。
   *
   * 只影响参考图与外貌锁定，**不改写剧本数据**（shot.characters 原样不动）。
   * 注意：打开后这些分镜的提示词会多出外貌锁定段，但 promptVersion 不变（不全局作废存量分镜缓存）；
   * 想让它们重画请用"强制重画/修复"入口。
   */
  shotCharacterFallback?: "none" | "scene";
}

/** 图片小说分镜任务的附加字段（#1133）：多人同框时除主身份外的其余角色基准图作追加 identity 参考 */
interface ShotImageTask extends ImageTask {
  /** 该分镜的全部出场角色卡片 id（按剧本顺序，已过滤无效 id）：守卫与日志用 */
  shotCharacterIds?: string[];
  /** 除主身份外还需追加基准图参考的任务 id（`<角色id>_threeview`，按顺序） */
  refFromTasks?: string[];
}

/** 立绘版 CG 任务的附加字段：与分镜同口径（主身份 + 追加身份），身份来源见 resolveShotCharacters 空声明复用 */
interface CgImageTask extends ImageTask {
  /** 该 CG 场景的全部出场角色卡片 id（按 scene.figures 顺序，已过滤无效 id）：守卫与日志用 */
  cgCharacterIds?: string[];
  /** 除主身份外还需追加三视图参考的任务 id（`<角色id>_threeview`，按顺序） */
  refFromTasks?: string[];
}

/** 分镜任务的全部出场角色：优先取构建时写入的全量列表，兼容旧字段单角色 */
export function shotCharacterIdsOf(task: ImageTask): string[] {
  const all = (task as ShotImageTask).shotCharacterIds;
  if (Array.isArray(all) && all.length) return all.filter((id) => typeof id === "string" && id);
  return task.characterId ? [task.characterId] : [];
}

/** CG 任务的全部出场角色：优先取构建时写入的全量列表，兼容旧字段单角色 */
export function cgCharacterIdsOf(task: ImageTask): string[] {
  const all = (task as CgImageTask).cgCharacterIds;
  if (Array.isArray(all) && all.length) return all.filter((id) => typeof id === "string" && id);
  return task.characterId ? [task.characterId] : [];
}

/**
 * 使用集合 + 卡片全量 → 出图顺序（**排序提示**，不是白名单）。
 *
 * 为什么不能当白名单用：`imageUsage` 是「上一次统计时的剧本用量」，而卡片是用户随时会编辑的。
 * 旧实现 `usageKnown ? (used ?? []) : 卡片全量` 会让用户后来在卡片里补的表情/服装/动作
 * **永远不出图**（哪怕剧本里已经标注了它们，渲染端只能回退默认立绘），而且没有任何提示——
 * 用户看到的是「我明明加了，素材页却写着不需要这张」。实测：某角色使用集合被写成 `["happy"]`，
 * 之后补的 sad/angry 再也不会被构建。
 *
 * 新口径：先按用量降序排「用过的」（每张都真的会上屏），再追加卡片里存在但没被统计到的
 * （新加的、以及上次统计时剧本还没写到的那部分），最后由档位预算裁剪。
 * 预算（figureBudgetFor）仍是硬上限，所以「补进来的」不会让张数失控。
 *
 * `used` 为空数组时**不追加**：那是「统计过、剧本确实一次没用」的省图凭据
 * （见 imageUsage.usageIsKnown），把它重新展开成卡片全量会让 #1576 省下的图全部回来。
 * 代价是「剧本零使用 + 卡片后加差分」仍不出图，这一点在日志与文档里如实说明。
 */
function prioritizeByUsage(used: readonly string[] | undefined, all: readonly string[]): string[] {
  if (!used?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of used) {
    const key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  // 追加卡片里存在但从未被统计到的项：保持卡片原顺序（同一次构建结果确定，不会来回漂移）
  for (const item of all) {
    const key = String(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * 立绘/表情/服装/动作清单的**唯一实现**（#1575）。
 *
 * 以前这三份清单在 `buildImageTasks` 里内联，素材页（stores/generate 的 figureRows）另抄了一份
 * 「关闭表情→仅默认 / 核心档→标准 5 / 完整档→角色自定义表情」的口径——两处靠注释约定一致。
 * 档位预算（次要角色/路人的张数上限）一旦只加在管线侧，素材页就会给永远不生成的图
 * 显示「缺图」，用户点「补全缺失图片」也补不回来。故清单派生收口到本文件，两边共用。
 *
 * 三份清单都按角色档位预算裁剪（core/figureBudget.ts）。预算判定只吃角色卡字段，
 * 因此任何调用方（主管线、单章跳过判定、章节灯、素材页、重生成）拿到的是同一份清单。
 */
export function figureEmotionEntries(
  char: CharacterCard,
  opts: { figureEmotions?: boolean; detail?: FigureDetail } = {},
): { raw: string; id: string }[] {
  const useEmotions = opts.figureEmotions !== false;
  const detail = opts.detail ?? "full";
  // 剧本使用记录（card.imageUsage，由剧本阶段写回）：有记录就**只出剧本真用到的表情**。
  // 实测某 30 章项目：9862 行台词里 emotion 只有 5 种标准值，而提取端给每角色 7~10 个自定义表情，
  // full 档全量生成 → 160 张里 115 张永远不会出现在任何一句台词上。
  //
  // 判据是**字段存在性**而不是 length（见 imageUsage.usageIsKnown）：
  //   · 无记录 = 剧本阶段没统计过（旧项目/只跑了提取）→ 回退卡片全量，宁可多出也不漏图；
  //   · 有记录但为空 = 统计过、剧本真没用 → 只留 normal 默认立绘，不再全量出图。
  //   实测某 30 章项目：9 个零台词角色若被当成"没统计"，会多出 63 张永远不上屏的差分。
  const usageKnown = usageIsKnown(char);
  const used = char.imageUsage?.emotions;
  // core 档：只用标准 5 表情（忽略 AI 自定义大表情集，省图）；
  // full 档：优先剧本真用到的表情，其次角色自定义表情集（AI 按剧情提取），缺省用标准 5 表情
  const baseEmotions = !useEmotions
    ? ["normal"]
    : detail === "core"
      ? FIGURE_EMOTIONS
      : (usageKnown ? prioritizeByUsage(used, char.emotions ?? []) : (char.emotions?.length ? char.emotions : FIGURE_EMOTIONS));
  // 强制包含 normal 并去重/消毒：表情集缺 normal 会导致默认立绘整张缺失、所有差分 refFromTask 断链；
  // 自定义表情名含中文/符号时旧实现直接拼文件名（可能路径穿越/覆盖），按动作同一口径 sanitize（原值保留给提示词）
  const list: { raw: string; id: string }[] = [];
  const seen = new Set<string>();
  for (const raw of ["normal", ...baseEmotions]) {
    const id = sanitizeId(String(raw)) || "normal";
    if (seen.has(id)) continue;
    seen.add(id);
    list.push({ raw: String(raw), id });
  }
  // 去重之后再裁：中文表情名可能被消毒成同一个 id，先裁后去重会让「预算 5 张」实际只剩 3 张。
  // 上限至少为 1，保证 normal（默认立绘）永远在——它是全部差分与渲染兜底的锚点。
  const budget = figureBudgetFor(char);
  return capByBudget(list, Math.max(1, budget.emotions));
}

/**
 * 服装差分清单：仅完整档 + 开三视图时产出（core 档跳过以省图），且受档位预算约束。
 * 有剧本使用记录时**只出剧情真穿过的服装**（实测某项目 80 张服装差分里只有 6 套被穿上；
 * 换装图缺失时渲染会回退默认立绘，所以裁掉不会有空场，只是那种换装看不到）。
 */
export function figureCostumeEntries(
  char: CharacterCard,
  opts: { detail?: FigureDetail; threeView?: boolean } = {},
): CharacterCostume[] {
  if (opts.threeView === false) return [];
  if ((opts.detail ?? "full") === "core") return [];
  if (!Array.isArray(char.costumes)) return [];
  // 判据是字段存在性：有记录但为空 = 剧本确认这套角色一次都没换过装 → 一套都不出。
  // 实测某 30 章项目：13 个角色「剧本确认 0 套换装」仍被回退成卡片全量，白出 43 张；
  // 全项目 59 张服装差分里 52 张从未被穿上。
  //
  // 有记录时把使用集合当**排序提示**（见 prioritizeByUsage）：剧情真穿过的排在前，
  // 卡片里新加/上次没统计到的接在后面，最后才按档位预算裁剪——否则用户后来补的服装
  // 永远不会被构建（剧本已经标注了换装，渲染端却只能回退默认立绘）。
  if (usageIsKnown(char)) {
    const used = char.imageUsage?.costumes ?? [];
    const byId = new Map(char.costumes!.map((ct) => [String(ct.id), ct]));
    const ordered = prioritizeByUsage(used, char.costumes!.map((ct) => String(ct.id)))
      .map((id) => byId.get(id))
      .filter(Boolean) as CharacterCostume[];
    return capByBudget(ordered, figureBudgetFor(char).costumes);
  }
  return capByBudget(char.costumes, figureBudgetFor(char).costumes);
}

/**
 * 动作立绘清单。
 * `maxActionsPerCharacter: 0` 表示**调用方不额外限制**（手动重生成/补缺要覆盖全部动作），
 * 但档位预算是硬上限：否则「补全缺失图片」会把路人的动作又一张张补回来，档位等于没设，
 * 而两条路径的文件名清单也会随之不一致（#1521 的复现条件）。
 */
export function figureActionEntries(
  char: CharacterCard,
  opts: { actions?: boolean; threeView?: boolean; maxActionsPerCharacter?: number } = {},
): CharacterAction[] {
  if (opts.threeView === false || opts.actions === false) return [];
  if (!Array.isArray(char.actions)) return [];
  // 有剧本使用记录：按**使用次数降序**挑（每张都用得上），而不是取卡面前 N 个——
  // 实测某项目出图端取前 2 个、剧本端从整表挑，结果 32 张里 15 张用不到，
  // 同时 69 处台词标注的动作根本没图（渲染回退默认立绘）。
  //
  // 判据是**字段存在性**而不是 length：`used?.length` 会把"统计过但一次没标注动作"的 NPC
  // 判成"没统计"，于是盲选卡面前 2 个动作（实测某 30 章项目 11 张纯浪费）。
  const usageKnown = usageIsKnown(char);
  const used = char.imageUsage?.actions;
  // 有记录：使用集合是**排序提示**（剧情用过的按用量降序在前，卡片里新加/上次没统计到的接在后面），
  // 最后由档位预算裁剪。旧实现只用使用集合，卡片后加的动作永远不出图。
  // 没记录：沿用旧的「卡面前 2 个」。
  const ordered = usageKnown
    ? (prioritizeByUsage(used, char.actions!.map((a) => String(a.id)))
        .map((id) => char.actions!.find((a) => String(a.id) === id))
        .filter(Boolean) as CharacterAction[])
    : char.actions;
  // 手动旋钮：>0 时按其裁剪；0 = 调用方不额外限制（重生成/补缺要覆盖全部）。
  // 缺省（未传）时：有使用记录则交给档位预算收口（主要角色 5 个），没有记录沿用旧的 2 个。
  const max = opts.maxActionsPerCharacter ?? (usageKnown ? 0 : 2);
  const manual = max > 0 ? ordered.slice(0, max) : ordered;
  return capByBudget(manual, figureBudgetFor(char).actions);
}

/** 档位预算汇总（日志用）：各档角色数 + 相比「全部角色按主要档出图」省下的差分张数 */
export function figureBudgetReport(
  cards: CharacterCard[],
  opts: { figureEmotions?: boolean; detail?: FigureDetail; threeView?: boolean; actions?: boolean; maxActionsPerCharacter?: number } = {},
): { byTier: Record<FigureTier, number>; saved: number } {
  const byTier: Record<FigureTier, number> = { main: 0, supporting: 0, cameo: 0 };
  let saved = 0;
  const count = (c: CharacterCard): number =>
    figureEmotionEntries(c, opts).length + figureCostumeEntries(c, opts).length + figureActionEntries(c, opts).length;
  for (const char of cards) {
    byTier[resolveFigureTier(char)]++;
    saved += count({ ...char, figureTier: "main" }) - count(char);
  }
  return { byTier, saved };
}

export function buildImageTasks(
  chapters: ChapterScript[],
  cards: ExtractionResult,
  opts: BuildImageTaskOptions = {},
): ImageTask[] {
  const tasks: ImageTask[] = [];
  const cgPerChapter = opts.cgPerChapter ?? 0;
  const maxPerChapter = opts.maxPerChapter ?? 0;
  const useEmotions = opts.figureEmotions !== false;
  const detail = opts.detail ?? "full";
  const threeView = opts.threeView !== false;
  const withActions = opts.actions !== false;
  // 不在这里兜底成 2：动作挑选交给 figureActionEntries——有剧本使用记录时按用量降序取
  // （档位预算收口，主要角色 5 个），没有记录时才沿用旧的「卡面前 2 个」。
  const maxActionsPerCharacter = opts.maxActionsPerCharacter;
  const backgroundsPerLocation = opts.backgroundsPerLocation ?? 0;
  // 缺省与项目默认值一致（不是 "off"）：调用方忘了传也必须和主管线算出同一份清单
  const backgroundReuse = opts.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE;
  const baseStyle = styleSuffix(opts.style);
  const style = opts.feedback ? `${baseStyle}, ${opts.feedback.trim().replace(/[。.]$/, "")}` : baseStyle;
  // 绿幕类提示词专用风格：人物/三视图/动作/服装/物品一律纯绿幕，风格文本里若带背景词
  // （风格综合/用户手写都可能带，如 "soft gradient background"）会与绿幕后缀冲突，先剥掉；
  // 背景/CG/锚点继续用完整风格（那里的背景描述是合法的）。
  const figureStyle = stripBackground(style);
  const useAnchor = opts.styleAnchor !== false;
  const imageOnly = opts.mode === "imageOnly";
  const shotsPerScene = opts.shotsPerScene ?? 0;
  const shotsPerChapter = opts.shotsPerChapter ?? 0;
  const shotsTotal = opts.shotsTotal ?? 0;
  let shotTotalCount = 0;
  let shotTotalReached = false;
  const cardById = new Map(cards.characters.map((c) => [c.id, c]));
  const cardIds = new Set(cardById.keys());
  // 空 characters 的分镜是否允许场景级推断兜底（默认否：空镜被硬塞人脸比漂移更刺眼，详见 resolveShotCharacters）
  const allowSceneInference = opts.shotCharacterFallback === "scene";
  // 图片小说：只为**真正有分镜**的角色建基准图（不出场的角色不花钱），口径与分镜任务构建完全一致
  const baselineIds = imageOnly ? imageOnlyBaselineCharacterIds(chapters, cardIds, opts.chapterIndexes, allowSceneInference) : null;

  // ① 全项目画风锚点：一张无人物场景基准图，作为所有背景/CG 的画风参考
  if (useAnchor) {
    tasks.push({
      kind: "anchor",
      id: "__anchor__",
      prompt: ANCHOR_PROMPT + style,
      fileName: "anchor_style.png",
      width: 1024,
      height: 576,
      usage: "风格锚点（画风基准）",
    });
  }

  for (const char of cards.characters) {
    // 图片小说：该角色没有分镜 → 不建基准图（不出场就不花钱；旧实现给全部角色出图）
    if (imageOnly && baselineIds && !baselineIds.has(char.id)) continue;
    // ① 三视图参考图（正/侧/背），作为该角色所有图像的图生图基准；
    //    若用户为角色设置了参考图，则以参考图为基准生成三视图（保持人物一致）
    // 图片小说：该任务改作「角色基准图」（单人正视全身，文件/映射键沿用 <id>_threeview）
    if (threeView) {
      if (!imageOnly) {
        tasks.push({
          kind: "threeview",
          id: `${char.id}_threeview`,
          characterId: char.id,
          ...backgroundVariants(
            stripBackground(char.threeViewPrompt || threeViewFallback(char.imagePrompt))
              + figureStyle
              + (char.referenceImage ? THREEVIEW_REF_HINT : ""),
            THREEVIEW_GREEN_SUFFIX,
            THREEVIEW_TRANSPARENT_SUFFIX,
          ),
          ...(char.referenceImage ? { references: [inlineIdentityReference(char.referenceImage)] } : {}),
          fileName: `threeview_${sanitizeId(char.id)}.png`,
          width: 1024,
          height: 1024,
          usage: `三视图-${char.name}`,
        });
      } else {
        // 基准图主体：角色固定外貌（剥掉绿幕/设定稿措辞）；极端情况下（角色卡无任何外貌描述）退回三视图主体
        const baselineBody = characterAppearanceAnchor(char)
          || stripCharacterSheetWording(stripBackground(char.threeViewPrompt || ""));
        if (!baselineBody) {
          logger.warn("images", `角色「${char.name}」没有可用的外貌描述，已跳过其基准图：该角色出场的分镜将无参考图、人物一致性无法保证`, { characterId: char.id });
        } else {
          tasks.push({
            kind: "threeview",
            id: `${char.id}_threeview`,
            characterId: char.id,
            ...backgroundVariants(
              baselineBody
                + figureStyle
                + (char.referenceImage ? CHARACTER_BASELINE_REF_HINT : ""),
              CHARACTER_BASELINE_SUFFIX,
              CHARACTER_BASELINE_TRANSPARENT_SUFFIX,
            ),
            ...(char.referenceImage ? { references: [inlineIdentityReference(char.referenceImage)] } : {}),
            fileName: `threeview_${sanitizeId(char.id)}.png`,
            width: 1024,
            height: 1024,
            promptVersion: CHARACTER_BASELINE_PROMPT_VERSION,
            usage: `角色基准图-${char.name}`,
          });
        }
      }
    }
    // ② 立绘/表情/动作/服装差分：图片小说模式一律不产出（#809：无立绘、无人物演出 UI）
    if (!imageOnly) {
      // ② 立绘（默认姿态）→ 以三视图为参考图
      // 表情清单（含 normal 强制、消毒去重、档位预算）见 figureEmotionEntries —— 唯一实现，
      // 素材页与这里共用，避免两处口径漂移（次要角色/路人的预算只加在一边会导致「界面恒缺图」）
      for (const { raw: emoRaw, id: emoId } of figureEmotionEntries(char, { figureEmotions: useEmotions, detail })) {
        const isNormal = emoId === "normal";
        tasks.push({
          kind: "figure",
          id: isNormal ? char.id : `${char.id}_${emoId}`,
          characterId: char.id,
          emotion: emoId,
          // 表情差分：GPT-Image 线路优先走编辑端点（以普通立绘为原图，只改表情、其余保持）
          ...(isNormal ? {} : { editVariant: "expression" as const }),
          ...(!isNormal && opts.feedback?.trim() ? { editInstructions: opts.feedback.trim() } : {}),
          prompt: emotionPrompt(char.imagePrompt, emoId, emoRaw) + REF_HINT + figureStyle + FIGURE_BG_SUFFIX,
          transparentPrompt: emotionPrompt(char.imagePrompt, emoId, emoRaw) + REF_HINT + figureStyle + FIGURE_TRANSPARENT_SUFFIX,
          refFromTask: isNormal ? (threeView ? `${char.id}_threeview` : undefined) : char.id,
          fileName: `figure_${sanitizeId(char.id)}_${emoId}.png`,
          width: 1024,
          height: 1024,
          usage: `立绘-${char.name}${isNormal ? "" : `（${emoRaw}）`}`,
        });
      }
      // ②b 服装差分立绘（基于三视图图生图；full 档才生成，core 档跳过以省图；
      //    每套只生成 normal 姿态作为换装底图，其余表情沿用当前服装；档位预算见 figureCostumeEntries）
      for (const ct of figureCostumeEntries(char, { detail, threeView })) {
        tasks.push({
          kind: "figure",
          id: `${char.id}_ct_${ct.id}`,
          characterId: char.id,
          emotion: "normal",
          costume: ct.id,
          prompt: stripBackground(ct.prompt) + REF_HINT + figureStyle + FIGURE_BG_SUFFIX,
          transparentPrompt: stripBackground(ct.prompt) + REF_HINT + figureStyle + FIGURE_TRANSPARENT_SUFFIX,
          refFromTask: `${char.id}_threeview`,
          fileName: `figure_${sanitizeId(char.id)}_ct_${sanitizeId(ct.id)}_normal.png`,
          width: 1024,
          height: 1024,
          usage: `立绘-${char.name}-${ct.name}`,
        });
      }
      // ③ 动作立绘（基于三视图图生图；按角色卡片提取，张数受 maxActionsPerCharacter 与档位预算双重约束）
      for (const a of figureActionEntries(char, { actions: withActions, threeView, maxActionsPerCharacter })) {
        tasks.push({
          kind: "action",
          id: `${char.id}_act_${a.id}`,
          characterId: char.id,
          actionId: a.id,
          prompt: stripBackground(a.prompt) + ACTION_CLARITY_HINT + REF_HINT + figureStyle + FIGURE_BG_SUFFIX,
          transparentPrompt: stripBackground(a.prompt) + ACTION_CLARITY_HINT + REF_HINT + figureStyle + FIGURE_TRANSPARENT_SUFFIX,
          refFromTask: `${char.id}_threeview`,
          fileName: `figure_${sanitizeId(char.id)}_act_${sanitizeId(a.id)}.png`,
          width: 1024,
          height: 1024,
          usage: `动作-${char.name}-${a.name}`,
        });
      }
    }
  }

  if (imageOnly) {
    // #1099：图片小说渲染端明确跳过物品图标演出（render.ts 只输出 intro 文字卡）、鉴赏室也不收录物品，
    // 生成即「付费后游戏内看不到」——这里直接不构建物品任务并告警，不再让开关静默烧钱。
    if (opts.includeItems) {
      logger.warn("images", "图片小说模式暂不支持物品图展示（渲染与鉴赏室都不展示），已跳过物品图生成", {
        items: cards.items.length,
      });
    }
  } else {
    for (const item of cards.items) {
      tasks.push({
        kind: "item",
        id: item.id,
        prompt: stripBackground(item.imagePrompt) + figureStyle + ITEM_BG_SUFFIX,
        transparentPrompt: stripBackground(item.imagePrompt) + figureStyle + ITEM_TRANSPARENT_SUFFIX,
        fileName: `item_${sanitizeId(item.id)}.png`,
        width: 1024,
        height: 1024,
        usage: `物品-${item.name}`,
      });
    }
  }

  // 空 characters 的分镜统计（构建期聚合告警，不逐张刷屏；运行期 runImageTask 还会按张再提示一次）：
  // inferred = 兜底推断出了身份（已挂参考图）；unresolved = 三层都查不到（只能纯文生图，人物一致性无保证）
  let shotsWithInferredCharacters = 0;
  let shotsWithoutCharacters = 0;
  // 立绘版 CG 统计（构建期聚合告警，不逐张刷屏）：有角色=挂三视图参考 + 外貌锁定 + edit；
  // 无角色（scene.figures 为空）= 保持纯文本生图
  let cgWithoutCharacters = 0;
  /** 因「同一地点每章上限」被裁掉的背景数（构建期聚合告警，不逐张刷屏） */
  let bgCapped = 0;
  /** #1580：背景复用省下的场景数（502 个场景实例 → N 张图），构建期聚合告警 */
  let bgReusedScenes = 0;
  /** #1580：复用口径下背景图总数（= 桶数），用于日志与「每章背景数上限」说明 */
  let bgBucketCount = 0;
  /** CG 事件缺提示词、已用场景背景+氛围兜底的数量（#1515 的坏缓存：cgEvent 只有 triggerIndex） */
  let cgMissingPrompt = 0;

  // 背景任务（立绘版）：两种口径
  //  · off  = 旧行为：一个场景实例一张图，由「每章同地点上限」收敛
  //  · 复用 = #1580：按「地点[×昼夜[×天气]]」分桶，一个桶一张图，桶内所有场景共用该文件
  // 复用路径必须**跨章**分组，所以放在章循环之外；CG 仍按章构建（在下面的章循环里）。
  if (!imageOnly) {
    if (backgroundReuse === "off") {
      for (const chapter of chapters) {
        // 单章节模式：只构建选中章节的背景，其余章节复用已有映射
        if (opts.chapterIndexes && !opts.chapterIndexes.has(chapter.chapter)) continue;
        let count = 0;
        // 同一地点在**本章内**最多出几张（见 selectBackgroundScenes 的说明）
        const bgSelection = selectBackgroundScenes(chapter, backgroundsPerLocation, backgroundReuse);
        bgCapped += bgSelection.skipped;
        for (const scene of bgSelection.scenes) {
          if (maxPerChapter > 0 && count >= maxPerChapter) break;
          tasks.push({
            kind: "background",
            id: scene.id,
            chapter: chapter.chapter,
            prompt: (scene.bgPrompt || `${scene.location} ${scene.atmosphere}, anime background`) + style + (useAnchor ? STYLE_ANCHOR_HINT : "") + BACKGROUND_EMPTY_SUFFIX,
            fileName: backgroundBucketFileName(scene, backgroundReuse),
            width: 1536,
            height: 1024,
            usage: `背景-${scene.location}`,
          });
          count++;
        }
      }
    } else {
      // 桶的**首次出现**（故事顺序）决定代表场景、任务 id 与提示词；文件名与种子只看桶键，
      // 与代表是谁无关——这是「先跑单章、后跑全书」不会重复计费的前提。
      const bucketOrder: string[] = [];
      const buckets = new Map<string, { rep: ChapterScript["scenes"][number]; chapter: number; sceneIds: string[]; chapters: number[] }>();
      let sceneTotal = 0;
      let dropped = 0;
      for (const chapter of chapters) {
        if (opts.chapterIndexes && !opts.chapterIndexes.has(chapter.chapter)) continue;
        let opened = 0;
        for (const scene of chapter.scenes) {
          sceneTotal++;
          const key = backgroundBucketKey(scene, backgroundReuse);
          const hit = buckets.get(key);
          if (hit) {
            // 同桶：并进已有的那张图（跨章也并——这正是省图的地方）
            hit.sceneIds.push(scene.id);
            if (!hit.chapters.includes(chapter.chapter)) hit.chapters.push(chapter.chapter);
            continue;
          }
          // 「每章背景数上限」在复用口径下按**本章新开的桶数**计（旧口径是场景数）
          if (maxPerChapter > 0 && opened >= maxPerChapter) {
            // 被裁的场景**必须并入已开的桶**（或自己开一个桶），不能直接丢掉：
            // 没有映射的场景在渲染端会退回"沿用上一张背景"，同一间房白天/夜里串图。
            // 这里改为并进**本章最后一个已开的桶**（同章内时间上最接近的一张），
            // 于是被裁的场景仍有图可查，且复用口径下不再产生"无映射场景"。
            const fallbackKey = bucketOrder[bucketOrder.length - 1];
            const target = fallbackKey ? buckets.get(fallbackKey) : undefined;
            if (target) {
              target.sceneIds.push(scene.id);
              if (!target.chapters.includes(chapter.chapter)) target.chapters.push(chapter.chapter);
            } else {
              // 本章第一个场景就撞上限（maxPerChapter 不可能小于 1，理论上不可达）：仍然开桶，宁可多一张也不留无映射场景
              bucketOrder.push(key);
              buckets.set(key, { rep: scene, chapter: chapter.chapter, sceneIds: [scene.id], chapters: [chapter.chapter] });
            }
            dropped++;
            continue;
          }
          opened++;
          bucketOrder.push(key);
          buckets.set(key, { rep: scene, chapter: chapter.chapter, sceneIds: [scene.id], chapters: [chapter.chapter] });
        }
      }
      for (const key of bucketOrder) {
        const b = buckets.get(key)!;
        tasks.push({
          kind: "background",
          id: b.rep.id,
          chapter: b.chapter,
          bgSceneIds: b.sceneIds,
          bgChapters: b.chapters,
          prompt: (b.rep.bgPrompt || `${b.rep.location} ${b.rep.atmosphere}, anime background`) + style + (useAnchor ? STYLE_ANCHOR_HINT : "") + BACKGROUND_EMPTY_SUFFIX,
          fileName: backgroundBucketFileName(b.rep, backgroundReuse),
          width: 1536,
          height: 1024,
          usage: `背景-${b.rep.location}`,
        });
      }
      bgBucketCount = bucketOrder.length;
      // 省下的张数 = 场景数 − 桶数 − 被「每章背景数上限」跳过的场景数（后者没被复用，只是没出图）
      bgReusedScenes = sceneTotal - bucketOrder.length - dropped;
      bgCapped += dropped;
    }
  }

  for (const chapter of chapters) {
    // 图片小说（#809）：只构建分镜任务（kind:"shot"）——画面由 shot 承担，
    // 不产出背景/CG 任务；无 shot 的场景在渲染侧保留上一张图（不会出现黑屏）。
    if (imageOnly) {
      if (opts.chapterIndexes && !opts.chapterIndexes.has(chapter.chapter)) continue;
      let chapterShotCount = 0;
      for (const scene of chapter.scenes) {
        const shots = shotsPerScene > 0 ? (scene.shots ?? []).slice(0, shotsPerScene) : (scene.shots ?? []);
        for (let si = 0; si < shots.length; si++) {
          if (shotsPerChapter > 0 && chapterShotCount >= shotsPerChapter) {
            logger.warn("images", `第 ${chapter.chapter + 1} 章分镜超过每章上限 ${shotsPerChapter}，已裁剪多余分镜（可提高上限后重跑）`, { chapter: chapter.chapter });
            break;
          }
          if (shotsTotal > 0 && shotTotalCount >= shotsTotal) {
            if (!shotTotalReached) {
              shotTotalReached = true;
              logger.warn("images", `分镜总量已达上限 ${shotsTotal}，停止派发新分镜（已完成产物保留；提高上限后可续跑）`, { shotsTotal });
            }
            break;
          }
          const shot = shots[si];
          // #1133：多人同框是常态——主身份取第一个有效角色，其余角色基准图作为追加 identity 参考，
          // 并把全部出场角色写进任务（守卫「任一角色基准图失败即不为该分镜付费生成」依赖它）。
          // 分镜没声明 characters 时按 resolveShotCharacters 分层兜底：scene.figures →（可选）同场分镜/说话人。
          // 漏标=无参考图=静默纯文生图=人物跨图漂移；但空镜被硬塞人脸更糟，故场景级推断默认关闭。
          const resolvedShot = resolveShotCharacters(shot, scene, cardIds, { allowSceneInference });
          const shotCharacters = resolvedShot.ids;
          if (resolvedShot.source === "scene-inferred") shotsWithInferredCharacters++;
          else if (!shotCharacters.length) shotsWithoutCharacters++;
          const identity = shotCharacters[0];
          const extraIdentities = shotCharacters.slice(1);
          const characterNames = shotCharacters
            .map((id) => cardById.get(id)?.name || id)
            .join("/");
          const shotTask: ShotImageTask = {
            kind: "shot",
            id: shot.id,
            chapter: chapter.chapter,
            sceneId: scene.id,
            shotIndex: si,
            ...(identity ? { characterId: identity, refFromTask: `${identity}_threeview` } : {}),
            ...(extraIdentities.length ? { refFromTasks: extraIdentities.map((id) => `${id}_threeview`) } : {}),
            ...(shotCharacters.length ? { shotCharacterIds: shotCharacters } : {}),
            // 有角色才可能走参考图编辑（editVariant=shot）；无角色时只能是纯文生图
            ...(shotCharacters.length ? { editVariant: "shot" as const } : {}),
            // 提示词约束版本：存量项目的旧分镜缓存判失效重画（否则修复对已有项目不生效）
            promptVersion: SHOT_PROMPT_VERSION,
            // 单幅整屏插画硬约束 + 每个出场角色的固定外貌重复（官方「Repeat the appearance constraints」）
            prompt: buildShotPrompt(
              shot.prompt,
              style,
              shotCharacters.map((id) => cardById.get(id)!).filter(Boolean),
            ),
            fileName: `shot_ch${chapter.chapter + 1}_${sanitizeId(scene.id)}_${si + 1}.png`,
            width: 1536,
            height: 1024,
            usage: `分镜-${scene.location}${shot.note ? `-${shot.note}` : ""}${shotCharacters.length > 1 ? `（${characterNames}）` : ""}`,
          };
          tasks.push(shotTask);
          chapterShotCount++;
          shotTotalCount++;
        }
        if (shotsTotal > 0 && shotTotalCount >= shotsTotal) break;
      }
      continue;
    }
    // 单章节模式：只构建选中章节的背景/CG 任务，其余章节复用已有映射
    if (opts.chapterIndexes && !opts.chapterIndexes.has(chapter.chapter)) continue;
    // 背景任务已在上面的章循环之外构建（复用口径要跨章分桶）
    let cgCount = 0;
    for (const scene of chapter.scenes) {
      if (cgPerChapter > 0 && cgCount >= cgPerChapter) break;
      if (scene.cgEvent) {
        // CG 键只用 scene.id（scene.id 已跨章唯一化）：旧键 cg_<章节号>_<scene> 导致
        // 光章节重编号就全作废、全重生成；旧版文件/映射由 repairImageAssets 与分区兜底迁移。
        // 立绘版 CG 的人物一致性：复用分镜同一身份口径 resolveShotCharacters——给空声明
        // `{ characters: [] }` 让它落到 `scene.figures` 层（CgEvent 本身无角色字段，不另写推断规则，
        // 也不开场景级推断：空 figures 的 CG 多是无人物空镜，硬塞人脸比漂移更糟）。
        const resolvedCg = resolveShotCharacters({ characters: [] }, scene, cardIds);
        const cgCharacters = resolvedCg.ids;
        if (!cgCharacters.length) cgWithoutCharacters++;
        const cgIdentity = cgCharacters[0];
        const cgExtraIdentities = cgCharacters.slice(1);
        const cgCards = cgCharacters.map((id) => cardById.get(id)!).filter(Boolean);
        const cgStyle = style + (useAnchor ? STYLE_ANCHOR_HINT : "");
        // 提示词兜底（#1576）：cgEvent 可能只有 triggerIndex——模型漏 imagePrompt 时，
        // 旧代码把 undefined 写进缓存（#1515），读回来就是空串。空提示词会让 CG 只剩
        // 「人物外貌锚点 + 画风」而没有任何场景内容：实测 11 张 CG 里 7 张提示词**逐字相同**。
        // 这里用场景自身的背景提示词 + 地点/氛围/时间兜底，让每张 CG 至少是"这一场戏"。
        const cgBody = (scene.cgEvent.imagePrompt || "").trim();
        const cgFallback = !cgBody;
        if (cgFallback) cgMissingPrompt++;
        const cgPromptBody = cgFallback ? cgFallbackPromptBody(scene) : cgBody;
        const cgTask: CgImageTask = {
          kind: "cg",
          id: scene.id,
          chapter: chapter.chapter,
          ...(cgIdentity ? { characterId: cgIdentity, refFromTask: `${cgIdentity}_threeview` } : {}),
          ...(cgExtraIdentities.length ? { refFromTasks: cgExtraIdentities.map((id) => `${id}_threeview`) } : {}),
          ...(cgCharacters.length ? { cgCharacterIds: cgCharacters } : {}),
          // 有角色才可能走三视图编辑（editVariant=scene）；无角色时只能是纯文生图
          ...(cgCharacters.length ? { editVariant: "scene" as const } : {}),
          // 提示词约束版本：只作用于有角色的 CG（存量旧 CG 缓存判失效重画一次）；
          // 无角色 CG 提示词逐字不变，缓存继续复用。兜底提示词另给一个版本号：
          // meta 里不含提示词正文，不升版本号的话"空提示词的旧 CG"会被当成缓存命中继续复用。
          ...(cgFallback
            ? { promptVersion: CG_FALLBACK_PROMPT_VERSION }
            : (cgCharacters.length ? { promptVersion: CG_PROMPT_VERSION } : {})),
          // 有角色=同一套外貌锁定 + 反设定稿硬约束；无角色=沿用旧纯文本生图口径（逐字不变）
          prompt: cgCharacters.length
            ? buildCgPrompt(cgPromptBody, cgStyle, cgCards)
            : cgPromptBody + style + (useAnchor ? STYLE_ANCHOR_HINT : ""),
          fileName: `cg_${sanitizeId(scene.id)}.png`,
          width: 1536,
          height: 1024,
          usage: `CG-${scene.cgEvent.title || scene.location || scene.id}`,
        };
        tasks.push(cgTask);
        cgCount++;
      }
    }
  }

  // 构建期聚合告警：每章/每次构建最多两条，不逐张刷屏
  if (imageOnly && shotsWithInferredCharacters > 0) {
    logger.warn(
      "images",
      `有 ${shotsWithInferredCharacters} 张分镜未声明 characters，已尝试用场景出场角色兜底（按同场景其它分镜声明的角色＋场景台词说话人推断）：这些分镜已挂上参考图与外貌锁定，但推断可能与画面实际不符（空镜会被硬塞人脸）`,
      { shots: shotsWithInferredCharacters, fallback: opts.shotCharacterFallback },
    );
  }
  if (imageOnly && shotsWithoutCharacters > 0) {
    logger.warn(
      "images",
      `有 ${shotsWithoutCharacters} 张分镜未声明角色，且无法推断（scene.figures 为空、也没有同场分镜/说话人可依据）：将退化为纯文本生图，人物一致性无法保证${
        allowSceneInference ? "" : "（如确认这些分镜确有角色，可开启 shotCharacterFallback:\"scene\" 强制用场景角色兜底）"
      }`,
      { shots: shotsWithoutCharacters, fallback: opts.shotCharacterFallback },
    );
  }
  // 立绘版 CG 聚合告警（只在产出 CG 的立绘版生效；imageOnly 不产出 CG）：scene.figures 为空的 CG
  // 保持纯文本生图（提示词逐字不变、缓存复用），这里聚合一条，不逐张刷屏
  if (!imageOnly && cgWithoutCharacters > 0) {
    logger.warn(
      "images",
      `有 ${cgWithoutCharacters} 张 CG 未能确定出场角色（scene.figures 为空）：将保持纯文本生图，人物一致性无法保证（如确认这些 CG 确有角色，请补齐对应场景的 figures）`,
      { cg: cgWithoutCharacters },
    );
  }
  // CG 缺提示词聚合告警（#1576）：这些 CG 的 cgEvent 只有 triggerIndex（模型漏 imagePrompt，
  // 旧代码把 undefined 写进了剧本缓存），已用场景背景+氛围兜底——不至于 11 张画成同一张，
  // 但比模型自己写的提示词弱，如实告知可重跑那几章剧本
  if (!imageOnly && cgMissingPrompt > 0) {
    logger.warn(
      "images",
      `有 ${cgMissingPrompt} 张 CG 的场景提示词为空（cgEvent 只有 triggerIndex，多为旧版缓存里的坏数据）：已用「场景背景 + 地点/氛围/时间」兜底生成，画面不会重复但贴合度弱于模型自写；重跑对应章节的剧本可恢复`,
      { cg: cgMissingPrompt },
    );
  }
  // 背景「同一地点」收敛告警：让用户知道被裁了多少、为什么（复用口径下这条已失效，见下）
  if (!imageOnly && bgCapped > 0 && backgroundReuse === "off") {
    logger.warn(
      "images",
      `同一地点的背景已按「每章最多 ${backgroundsPerLocation} 张」收敛，本次少生成 ${bgCapped} 张（实测同地点最多被画过 79 次）；要保留全部氛围图，请在生成设置里把「同一地点背景上限」设为 0`,
      { skipped: bgCapped, perLocation: backgroundsPerLocation },
    );
  }
  // 背景复用（#1580）的可见性：502 个场景实例为什么只出 300 张，必须在日志里说清楚
  if (!imageOnly && backgroundReuse !== "off" && bgBucketCount > 0) {
    const modeLabel = backgroundReuse === "location" ? "地点"
      : backgroundReuse === "locationTime" ? "地点 × 昼夜"
      : "地点 × 昼夜 × 天气";
    logger.info("images", "背景复用已生效", { mode: backgroundReuse, buckets: bgBucketCount, scenes: bgBucketCount + bgReusedScenes, reusedScenes: bgReusedScenes });
    logger.info(
      "images",
      `背景复用（按「${modeLabel}」分桶）：${bgBucketCount + bgReusedScenes} 个场景实例 → ${bgBucketCount} 张背景图，同桶场景共用一张、少生成 ${bgReusedScenes} 张（每张仍会被这些场景引用，不是丢弃）；要恢复"一个场景一张"，请在生成设置里把「背景复用」改为「关闭」`,
      { buckets: bgBucketCount, reusedScenes: bgReusedScenes, mode: backgroundReuse },
    );
  }
  if (!imageOnly && backgroundReuse !== "off" && bgCapped > 0) {
    logger.warn("images", `背景复用口径下仍有 ${bgCapped} 个场景因「每章背景数上限」被跳过（按本章新开的桶数计），它们会沿用上一张背景`, { skipped: bgCapped, maxPerChapter });
  }

  // B77：figure 键唯一性断言。threeview/figure/action 都会写 result.figure，同 id 会互相覆盖——
  // 例如角色 "alice_threeview" 的立绘 id 与角色 "alice" 的三视图 id 相同，实际只留下一张图。
  // 这里在构建期显式失败（含冲突键与来源），由既有调用方失败隔离处理，不再等覆盖后才告警。
  const figureKeySources = new Map<string, string>();
  for (const t of tasks) {
    if (t.kind !== "figure" && t.kind !== "threeview" && t.kind !== "action") continue;
    const source = `${t.kind}:${t.id}（${t.usage ?? t.fileName}）`;
    const existing = figureKeySources.get(t.id);
    if (existing && existing !== source) throw new ImageTaskKeyConflictError(t.id, [existing, source]);
    figureKeySources.set(t.id, source);
  }

  // 确定性种子：按任务 id 哈希派生（baseSeed + fnv1a(id)），与任务顺序无关——
  // 增删角色/章节不再导致后续所有任务种子漂移，旧实现 baseSeed+i 顺序分配一动全变。
  // 同 id 出现多次（如裸调 buildImageTasks 未做跨章去重时）按出现次序加盐，保证同输入下唯一且稳定；
  // 管线内已做 dedupeSceneIdsAcrossChapters，实跑中 id 唯一、不触发加盐分支。
  if (opts.baseSeed !== undefined) {
    const seen = new Map<string, number>();
    for (const t of tasks) {
      // 背景复用（#1580）：种子必须由**桶**决定而不是代表场景——
      // 同一桶在「单章构建」与「整本构建」里的代表场景不同（各自范围的首个场景），
      // 若按 id 派生种子，同一张图在两次运行里会拿到不同种子 → 画风不一致、还会绕过缓存。
      const key = t.kind === "background" && backgroundReuse !== "off"
        ? `background:${t.fileName}`
        : `${t.kind}:${t.id}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      // 种子输入含 kind：background:s1 与 cg:s1 同 scene.id 不能同种子
      t.seed = taskSeedForId(opts.baseSeed, n > 1 ? `${key}#${n}` : key);
    }
  }

  return tasks;
}

/** 任务 id 稳定种子：FNV-1a 哈希后叠加基数，钳制到 31bit 正整数（各图片 API 通用范围） */
export function taskSeedForId(baseSeed: number, taskId: string): number {
  let h = 2166136261;
  for (const ch of taskId) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619);
  }
  return (Math.floor(baseSeed) + (h >>> 0)) % 2147483647;
}

async function copyMaterial(mat: MaterialAsset, targetPath: string): Promise<void> {
  if (!(await tauri.pathExists(mat.path).catch(() => false))) {
    throw new ReferenceImageError(`Declared material is missing: ${mat.path}`, "REFERENCE_MISSING");
  }
  try {
    await tauri.copyFile(mat.path, targetPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReferenceImageError(`Declared material could not be copied: ${mat.path} (${reason})`, "REFERENCE_MISSING");
  }
}

/** 生成失败是否可重试（网络/5xx/429/超时/参考图类/服务端临时错误可重试；参数/鉴权/格式类不可重试） */

/* ==================== 模型侧透明底（gpt-image 系）====================
 * 官方 gpt-image 走 /v1/images/generations 时支持 `background: "transparent"`（要求 output_format: png），
 * 模型直接产出带 alpha 的 PNG——比「绿幕 + 本地色度键」干净（无绿边、无发丝缝隙残留），
 * 也省掉一次本地抠图。整条链路三件事：
 *   ① 提示词换成透明底版（不再拼绿幕，见 FIGURE_TRANSPARENT_SUFFIX / backgroundVariants）；
 *   ② 请求体带 background/output_format（经模板 requestMap 的 $background / $outputFormat，见 templates.ts）；
 *   ③ **回执校验**：返回图没有 alpha 就说明该线路忽略了参数 → warn 一次 + 自动回退绿幕 + 色度键。
 * 默认关闭：能力标记只有确实支持的模板才开（templates.ts 的 openai-image），
 * 且还要用户在生成设置里打开开关（configState.cutout.transparentBackground）。
 */

/** 已被实测否决透明底的线路（baseUrl|model|adapter）：回执图没有 alpha 时记入。
 *  同一条线路一次运行只提示一次、也只白试一次——后续任务直接走绿幕路径，不再多烧一次付费调用。 */
const transparentUnsupportedLines = new Set<string>();

/** 复位否决集合（仅测试用：否则同进程内的后续用例看不到已记录过的线路） */
export function resetTransparentBackgroundLines(): void {
  transparentUnsupportedLines.clear();
}

/** 线路标识：同一 baseUrl + model + 适配器才算同一条线路（换模型/换线路要重新实测） */
export function transparentLineKey(cfg: ApiConfig | undefined): string {
  if (!cfg) return "";
  const base = (cfg.baseUrl ?? "").replace(/\/+$/, "").toLowerCase();
  return `${base}|${(cfg.model ?? "").toLowerCase()}|${cfg.adapter ?? ""}`;
}

/** 该线路是否已在本次运行内被实测否决透明底 */
export function transparentBackgroundRejected(cfg: ApiConfig | undefined): boolean {
  const key = transparentLineKey(cfg);
  return !!key && transparentUnsupportedLines.has(key);
}

/**
 * 是否走模型侧透明底（纯函数，供单测）：四个条件同时成立才走 ——
 *  ① 任务本身带透明底版提示词（只有立绘/动作/物品/三视图这类原本强制绿幕的任务有；
 *     背景/CG/分镜不需要透明底，一律 false）；
 *  ② 用户在生成设置里打开了开关（默认关闭）；
 *  ③ 当前线路模板声明 supportsTransparentBackground（默认不声明=不支持）；
 *  ④ 该线路本次运行内还没被实测否决（回执图没有 alpha 时记入）。
 * 条件 ③ 是「不硬编码在 universal.ts 里」的关键：能力由模板声明，执行期只做与运算。
 */
export function shouldUseTransparentBackground(input: {
  hasTransparentPrompt: boolean;
  settingEnabled: boolean;
  templateSupports: boolean;
  lineRejected: boolean;
}): boolean {
  return input.hasTransparentPrompt && input.settingEnabled && input.templateSupports && !input.lineRejected;
}

/** 本次任务是否走模型侧透明底（读用户设置 + 当前线路模板 + 否决集合） */
export function resolveTransparentBackground(cfg: ApiConfig | undefined, task: ImageTask): boolean {
  return shouldUseTransparentBackground({
    hasTransparentPrompt: !!task.transparentPrompt,
    settingEnabled: configState.cutout?.transparentBackground === true,
    // 用与 generateImage 同一个模板解析函数：存量通道 adapter 是空串时，实际请求按协议兜底到
    // openai-image，能力判定必须看到同一个模板（否则开关打开也永远不生效）。
    templateSupports: cfg ? resolveImageTemplate(cfg).supportsTransparentBackground === true : false,
    lineRejected: transparentBackgroundRejected(cfg),
  });
}

/** 线路忽略透明底参数时的**唯一一次**告警（带可执行修复建议）+ 记入否决集合 */
function warnTransparentUnsupported(
  cfg: ApiConfig | undefined,
  log: (ev: PipelineEvent) => void,
  detail: string,
): void {
  const key = transparentLineKey(cfg);
  if (key && transparentUnsupportedLines.has(key)) return;
  if (key) transparentUnsupportedLines.add(key);
  logger.warn("images", "线路不支持透明底，回退绿幕 + 色度键", {
    base: cfg?.baseUrl,
    model: cfg?.model,
    detail,
  });
  log({
    step: "图像",
    message: `当前图像线路「${cfg?.model ?? "未配置"}」不支持透明底：${detail}，`
      + "已自动回退绿幕 + 本地抠图。本次运行后续图片直接走绿幕路径（重启后仍会先试一张；不需要的话可在「API 配置」页关掉「立绘透明底」开关）",
    level: "warn",
    at: Date.now(),
  });
}

/** 只把明确拒绝透明底相关参数的 400 当作能力缺失，其他错误维持原有处理。 */
function rejectsTransparentParameter(status: number | undefined, message: string): boolean {
  return status === 400
    && /\b(?:background|output_format)\b/i.test(message)
    && /unknown|unrecognized|unexpected|unsupported|not\s+(?:supported|allowed|permitted)|does\s+not\s+support|supported\s+values|不支持|未知参数|未识别|不允许/i.test(message);
}

export async function ensureCutout(
  path: string,
  task: ImageTask,
  log: (ev: PipelineEvent) => void,
): Promise<string> {
  // 立绘/动作/物品抠出无背景透明底（优先 AI 抠图，可识别任意背景；失败降级色度键/保留原图）。
  // 三视图/背景/CG 不在此处调用（保持自然背景）。
  try {
    const mode = configState.cutout?.mode ?? "ai";
    // 抠图方式=关闭：直接保留原图（日志明确标注，方便确认当前生效方式）
    if (mode === "off") {
      log({ step: "图像", message: `无背景立绘（未抠图，开关已关闭）：${task.usage}`, level: "info", at: Date.now() });
      return path;
    }
    const b64 = await tauri.readFileBase64(path);
    // 已带透明通道（模型侧透明底 / 用户素材本身就是透明 PNG）→ 不重复抠图。
    // 判据走 tauri.hasTransparency（桌面 Rust has_transparency 与网页 webHasTransparency 同口径，
    // 见 tests/unit-transparency-parity.ts），三端一致。
    if (await tauri.hasTransparency(b64)) {
      if (task.transparentPrompt) {
        log({ step: "图像", message: `图片已带透明通道，跳过本地抠图：${task.usage}`, level: "info", at: Date.now() });
      }
      return path;
    }
    // 抠图方式=色度键：跳过 AI 模型直走色度键；=AI 优先：先试 AI，失败降级色度键
    const aiResult = mode === "ai" ? await tryAiCutout(b64, task, log) : null;
    if (aiResult) {
      // B71：抠图结果按字节签名落 `.png`（GIF 等未识别时保持原扩展名）
      const pngPath = withDetectedExt(path, aiResult);
      await tauri.writeFileBase64(pngPath, aiResult);
      if (pngPath !== path) {
        await tauri.removePath(path).catch(() => {});
      }
      log({ step: "图像", message: `无背景立绘（AI 抠图）：${task.usage}`, level: "info", at: Date.now() });
      return pngPath;
    }
    const res = await tauri.cutoutImage(b64, 40);
    // 深色背景（黑/墨蓝等）：色度键无法区分黑发/黑衣服/深色物品与深色背景，硬抠会把主体抠成半透明灰。
    // 保留原图（宁可有背景也不伤主体），提示用户可改用 AI 抠图或重新生成绿幕立绘。
    if (res.method === "skip-dark") {
      log({
        step: "图像",
        message: `背景为深色，色度键无法安全抠出主体，已保留原图：${task.usage}（可改用 AI 抠图或重新生成绿幕立绘）`,
        level: "warn",
        at: Date.now(),
      });
      return path;
    }
    // 过激保护（Rust/Web 均可能返回）：透明占比过高说明主体被误抠，保留原图而不是把残缺图当「已抠图」写盘
    if (res.method === "skip-overcut") {
      log({
        step: "图像",
        message: `色度键抠图疑似过激（主体可能被误删），已保留原图：${task.usage}（可改用 AI 抠图或重新生成绿幕立绘）`,
        level: "warn",
        at: Date.now(),
      });
      return path;
    }
    const out = res.dataB64;
    // B71：色度键结果按字节签名落 `.png`（GIF 等未识别时保持原扩展名）
    const pngPath = withDetectedExt(path, out);
    await tauri.writeFileBase64(pngPath, out);
    if (pngPath !== path) {
      await tauri.removePath(path).catch(() => {});
    }
    const method = res.method === "ai" ? "AI 抠图" : "色度键抠图";
    log({ step: "图像", message: `无背景立绘（${method}）：${task.usage}`, level: "info", at: Date.now() });
    return pngPath;
  } catch (e) {
    const msg = errMsg(e);
    const hint = cutoutErrorHint(msg);
    log({
      step: "图像",
      message: `抠图失败，保留原图：${task.usage}（${msg.slice(0, 220)}${hint ? " " + hint : ""}）`,
      level: "warn",
      at: Date.now(),
    });
    return path;
  }
}

/** AI 抠图（可选模型，手动下载）：未启用/模型未安装/推理失败均返回 null，由调用方降级。 */
let aiCutoutHintLogged = false;

async function tryAiCutout(
  b64: string,
  task: ImageTask,
  log: (ev: PipelineEvent) => void,
): Promise<string | null> {
  const settings = configState.cutout;
  if (settings?.mode !== "ai") return null;
  const { findCutoutModel, cutoutModelStatus, aiCutoutImage, cutoutModelExpectedPath } = await import("./cutout");
  const model = findCutoutModel(settings.modelId);
  let status: { installed: boolean };
  try {
    status = await cutoutModelStatus(model);
  } catch {
    return null;
  }
  if (!status.installed) {
    // 只提示一次，避免批量生成时刷屏；带上期望位置，目录对不上时一眼可见
    if (!aiCutoutHintLogged) {
      aiCutoutHintLogged = true;
      const expected = await cutoutModelExpectedPath(model).catch(() => model.filename);
      log({
        step: "图像",
        message: `AI 抠图模型「${model.label}」（${model.sizeMB} MB）未安装（期望位置：${expected}），已用色度键抠图：${task.usage}（可到「API 配置」页下载模型）`,
        level: "info",
        at: Date.now(),
      });
    }
    return null;
  }
  try {
    const result = await aiCutoutImage(b64, model.id, { despill: true });
    return result.dataB64;
  } catch (error) {
    const raw = errMsg(error);
    // dev 下 onnxruntime 胶水模块走 /onnx 中间件：报错里带这些关键字基本就是 dev 没重启
    const devHint = /onnx|ort-wasm|\.jsep|should not be imported from source code/i.test(raw)
      ? "（疑似 dev 服务器未重启：请 Ctrl+C 后重新启动再试）"
      : "";
    log({
      step: "图像",
      message: `AI 抠图失败（模型「${model.label}」）：${raw.slice(0, 300)}${devHint}，降级色度键：${task.usage}`,
      level: "warn",
      at: Date.now(),
    });
    return null;
  }
}

interface ImageRunOptions {
  materials?: MaterialAsset[];
  /** 跳过缓存强制重生成（会覆盖同一文件名的缓存文件） */
  force?: boolean;
  /** 表情差分参考图：normal 立绘路径（单素材重生成时传入） */
  figureBase?: Record<string, string>;
  /** Approved project references. File reads are resolved immediately before an API request. */
  visualBible?: ProjectVisualBible;
  outputDir?: string;
  /** 多模态模型自检：生成后核对图片是否符合描述，不合格自动重生成 1 次 */
  verifyCfg?: ApiConfig;
  /** 多模态模型：生成前把参考图描述成文字合入提示词，使图生图更严格还原参考图（可选） */
  visionCfg?: ApiConfig;
  /** 文本 LLM：内容审查（裸露/色情/未成年等）时用 LLM 把提示词改写成安全版后重试 */
  safeRewriteCfg?: ApiConfig;
  /** 风格锚点图路径：背景/CG 以其为参考图统一画风（仅当任务无其它参考图时生效） */
  styleAnchorPath?: string;
  /**
   * 负面提示词（走适配器模板 $negativePrompt，模板未映射则忽略）。
   * 缺省即 DEFAULT_NEGATIVE——见 runImageTask 内部 `resolvedNegative` 的说明：
   * 默认值写在执行侧而不是各调用方，结构上消除「某个调用方忘了传」。
   */
  negativePrompt?: string;
  /**
   * 内部开关（透明底回退用，产品路径不要传）：true = 本次不走模型侧透明底，直接用绿幕提示词。
   * 回退递归调用时传 true，避免「回退 → 又走透明底 → 又被忽略」的递归。
   */
  noTransparentBackground?: boolean;
  /** 生成失败重试次数（默认 3 次，含首次；网络/临时错误自动重试） */
  retryCount?: number;
  /**
   * 单张素材 base64 体积上限（缺省 MAX_IMAGE_B64_BYTES）。
   * 只给单测用来构造「超规格响应」而不用真的造 32MB 载荷；产品路径不要传。
   */
  maxImageBytes?: number;
  /**
   * 协作式中止检查（与 generateImages 同口径）：返回 true 时不再发起任何新的付费请求
   * （参考图描述 / 图像生成 / 提示词改写 / 退避重试 / 自检）。已在途的请求无法撤回，
   * 其结果是已付费产物，仍会保留落盘。缺省（undefined）表示不中止。
   */
  isAborted?: () => boolean;
}

interface ImageReferenceResolutionContext {
  outputDir: string;
  imageCacheDir?: string;
  visualBible?: ProjectVisualBible;
  figureBase?: Record<string, string>;
  styleAnchorPath?: string;
}

async function fileReference(
  path: string,
  role: ImageReference["role"],
  label: string,
  required = true,
): Promise<ImageReference> {
  if (!(await tauri.pathExists(path).catch(() => false))) {
    throw new ReferenceImageError(`${label} is missing: ${path}`, "REFERENCE_MISSING");
  }
  try {
    const dataB64 = await tauri.readFileBase64(path);
    if (!dataB64.trim()) throw new Error("empty file");
    return { role, dataB64, mime: imageMimeForPath(path), sourcePath: path, required };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ReferenceImageError(`${label} could not be read: ${path} (${message})`, "REFERENCE_MISSING");
  }
}

function visualBibleArtifactCachePath(outputDir: string, storedPath: string): string {
  return `${outputDir.replace(/[\\/]$/, "").replace(/\\/g, "/")}/.novel2vn/visual-bible/${storedPath}`;
}

export async function resolveImageTaskReferences(
  task: ImageTask,
  context: ImageReferenceResolutionContext,
): Promise<ImageReference[]> {
  const references = [...(task.references ?? [])];
  const bible = context.visualBible?.status === "approved" ? context.visualBible : undefined;
  const bibleCharacter = task.characterId ? bible?.characters[task.characterId] : undefined;
  const characterDerivative = task.kind === "figure" || task.kind === "action";

  if (task.refFromTask) {
    let generatedPath = context.figureBase?.[task.refFromTask];
    if (!generatedPath && context.imageCacheDir && task.characterId) {
      const referenceName = task.refFromTask === task.characterId
        ? `figure_${sanitizeId(task.characterId)}_normal.png`
        : task.refFromTask === `${task.characterId}_threeview`
          ? `threeview_${sanitizeId(task.characterId)}.png` : undefined;
      if (referenceName) generatedPath = (await cacheHit(context.imageCacheDir, referenceName)) ?? undefined;
    }
    let identity: ImageReference | null = null;
    const costumeSheet = task.costume ? bibleCharacter?.costumeSheets?.[task.costume] : undefined;
    // A cached default outfit must not override the costume sheet the user approved.
    const candidates = [
      ...(costumeSheet?.threeViewPath ? [visualBibleArtifactCachePath(context.outputDir, costumeSheet.threeViewPath)] : []),
      ...(generatedPath ? [generatedPath] : []),
      ...(bibleCharacter ? [visualBibleArtifactCachePath(context.outputDir, bibleCharacter.threeViewPath)] : []),
    ];
    for (const candidate of new Set(candidates)) {
      try {
        identity = await fileReference(candidate, "identity", `Identity for ${task.id}`);
        break;
      } catch (e) {
        logger.warn("images", "人物参考图缺失，尝试下一个身份来源", {
          task: task.id, path: candidate, error: errMsg(e),
        });
      }
    }
    if (identity) references.unshift(identity);
    // 身份参考缺失必须显式失败（进入「失败项」可逐条重试/补图），不再静默降级为纯文本生图：
    // 旧实现静默降级会让角色形象与已批准三视图漂移，违背 README「参考文件缺失会明确报错」承诺
    if (!identity) {
      throw new ReferenceImageError(
        `Identity reference missing for task ${task.id} (refFromTask=${task.refFromTask})`,
        "REFERENCE_MISSING",
      );
    }
    // #1133：多人分镜/多人 CG 的其余出场角色三视图作为追加 identity 参考（非必需——模型参考图上限不足时
    // 由 routeImageReferences 按序截断，避免 3 人以上同框直接 REFERENCE_UNSUPPORTED 硬失败）。
    for (const refTask of (task as ShotImageTask & CgImageTask).refFromTasks ?? []) {
      const extraPath = context.figureBase?.[refTask];
      if (!extraPath) continue;
      try {
        references.push(await fileReference(extraPath, "identity", `Generated identity ${refTask} for ${task.id}`, false));
      } catch (e) {
        logger.warn("images", "分镜追加身份参考读取失败（按已有参考继续）", {
          task: task.id,
          refTask,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } else if (characterDerivative && bibleCharacter) {
    try {
      references.unshift(await fileReference(
        visualBibleArtifactCachePath(context.outputDir, bibleCharacter.threeViewPath),
        "identity",
        `Approved identity for ${task.characterId}`,
      ));
    } catch (e) {
      // 视觉守门图缺失：显式失败而不是静默纯文生图（保持角色一致性承诺）
      logger.warn("images", "视觉守门参考图缺失，任务失败等待补图", {
        task: task.id,
        characterId: task.characterId,
        error: e instanceof Error ? e.message : String(e),
      });
      throw new ReferenceImageError(
        `Approved identity missing for task ${task.id} (character=${task.characterId})`,
        "REFERENCE_MISSING",
      );
    }
  } else if (task.kind === "threeview" && bibleCharacter && !references.some((reference) => reference.role === "identity")) {
    const storedPath = bibleCharacter.sourceReferencePath ?? bibleCharacter.threeViewPath;
    try {
      references.unshift(await fileReference(
        visualBibleArtifactCachePath(context.outputDir, storedPath),
        "identity",
        `Character source for ${task.characterId}`,
      ));
    } catch (e) {
      logger.warn("images", "三视图源参考图缺失，任务失败等待补图", {
        task: task.id,
        characterId: task.characterId,
        error: e instanceof Error ? e.message : String(e),
      });
      throw new ReferenceImageError(
        `Three-view source reference missing for task ${task.id} (character=${task.characterId})`,
        "REFERENCE_MISSING",
      );
    }
  }

  if (bible) {
    // 全局风格参考图只用于 BG/CG，不用于角色图（三视图/立绘/动作已有 identity 参考链）。
    // style_reference 参数的"人物特征污染"会导致角色偏离自身描述（如"男身体女头"）。
    const isCharacterImage = task.kind === "threeview" || task.kind === "figure" || task.kind === "action";
    if (!isCharacterImage) {
      try {
        references.push(await fileReference(
          visualBibleArtifactCachePath(context.outputDir, bible.styleReferencePath),
          "style",
          "Approved global style reference",
          false,
        ));
      } catch (e) {
        // 风格参考图缺失：仅降级为文字风格约束（styleDescription 已合入提示词），不阻断
        logger.warn("images", "全局风格参考图缺失，该任务仅用文字风格约束", {
          task: task.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } else if ((task.kind === "background" || task.kind === "cg") && context.styleAnchorPath) {
    try {
      references.push(await fileReference(context.styleAnchorPath, "style", "Legacy style anchor", false));
    } catch (e) {
      logger.warn("images", "风格锚点图缺失，该任务仅用文字风格约束", {
        task: task.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return references;
}

/** 单个图像任务的已知提示词字符上限：配置里显式设置优先；否则按适配器取常见服务限制。返回 0 = 不主动截断 */
export function imagePromptLimitFor(cfg: ApiConfig): number {
  const n = cfg.extra?.imagePromptCharLimit;
  if (typeof n === "number" && Number.isFinite(n) && n > 0) return Math.floor(n);
  if (cfg.adapter === "minimax-image") return 1500;
  return 0;
}

/** 从服务端报错里解析提示词长度上限（如「prompt length must be less than 1500」），解析不到返回 0 */
export function promptLimitFromError(message: string): number {
  const m =
    /prompt length must be less than (\d+)/i.exec(message)
    ?? /提示词.{0,24}(?:超过|不能大于|需小于|必须少于|≤|小于)\s*(\d{3,})/.exec(message);
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 200 ? n : 0;
}

/**
 * 把超长绘图提示词压缩到 maxChars 以内：
 * 1. 绿幕/三视图/无人背景/分镜外貌锁定等「背景约束后缀」整段优先保留（生成质量依赖，头部给它让预算）；
 * 2. 头部（主体描述）按逗号短语边界截断，去掉中间的风格长句；
 * 3. 极端受限（后缀都放不下）时只保留后缀尾部。
 * 分镜提示词里「外貌锁定段」排在「单幅插画硬约束段」之前，两者都在尾部，一起保住。
 */
export function fitImagePrompt(prompt: string, maxChars: number): string {
  if (prompt.length <= maxChars) return prompt;
  const constraintIdx = prompt.search(/, solid chroma key green|, on a solid chroma key green|, three-view character reference sheet|, environment-only background plate|, single character reference portrait|, character appearance lock/i);
  let tail = "";
  let headLimit = maxChars;
  if (constraintIdx >= 0) {
    tail = prompt.slice(constraintIdx);
    headLimit = maxChars - tail.length;
  }
  if (headLimit <= 160) {
    return tail ? safeSlice(tail, maxChars) : safeSlice(prompt, maxChars);
  }
  let head = safeSlice(constraintIdx >= 0 ? safeSlice(prompt, constraintIdx) : prompt, headLimit);
  const lastComma = head.lastIndexOf(", ");
  if (lastComma > headLimit * 0.5) head = head.slice(0, lastComma);
  head = head.replace(/[,;，；\s]+$/, "");
  return tail ? `${head}${tail}` : head;
}

/* ---------- B69：图像缓存旁路参数元数据 ----------
 * 缓存 key 只有文件名，模型/种子/负面词/尺寸变化后旧图会被误命中（改了模型仍复用旧画风）。
 * 生成时把本次参数摘要写入 `<图>.meta.json`，命中时比对；旧缓存无 meta 视为命中（兼容存量）。 */

interface ImageArtifactMeta {
  v: 1;
  identityFingerprint?: string;
  adapter: string | null;
  model: string | null;
  seed: number | null;
  negativePrompt: string | null;
  /** 提示词版本（图片小说分镜/角色基准图）：与当前任务不一致即视为旧缓存、重新生成。
   *  缺失=0（存量缓存），`imageMetaMatches` 里按 ?? 0 兜底。 */
  promptVersion: number;
  width: number;
  height: number;
  /**
   * 本次是否请求了模型侧透明底：开关一开一关会让**同一文件名**的缓存图含义完全不同
   * （绿幕底 vs 透明底），而提示词正文不进 meta，只靠负面词差异兜不住
   * （用户自定义了不含「纯色背景」词的负面词时，切开关就不会失效）。
   * 存量 meta 无此字段 = false（旧行为），与开关关闭时一致，不误伤存量缓存。
   */
  transparent?: boolean;
}

/** 分镜提示词约束版本：① 单幅整屏插画硬约束 ② 重复角色固定外貌 ③ 走参考图 edit。
 *  +1 会让存量项目的旧分镜缓存判失效重画——修复必须对已有项目生效（旧分镜正是有问题的那些）。 */
const SHOT_PROMPT_VERSION = 2;

/** 图片小说角色基准图提示词版本：① 由三视图转面稿改为单人正视全身（避免版式传染给分镜）。
 *  同上，仅影响 imageOnly 的基准图任务；立绘版三视图不带此版本号，缓存照旧复用。 */
const CHARACTER_BASELINE_PROMPT_VERSION = 2;

/** 立绘版 CG 提示词约束版本：① 复用分镜同一套外貌锁定 + 反设定稿硬约束 ② 走三视图 edit。
 *  只写在有角色的 CG 任务上（无角色 CG 提示词逐字不变、不带版本号）：存量有角色 CG 缓存判失效重画一次。 */
export const CG_PROMPT_VERSION = 1;

/**
 * CG 提示词兜底版本（#1576）：cgEvent 缺 imagePrompt 时改用「场景背景 + 地点/氛围/时间」兜底。
 * meta 摘要里不含提示词正文，必须另给版本号才能让"空提示词的存量 CG"判失效重画一次。
 */
const CG_FALLBACK_PROMPT_VERSION = CG_PROMPT_VERSION + 1;

/** 剥掉背景提示词里的「无人物/空镜」措辞：CG 里要有人，不能把"empty, no people"原样带进去 */
function stripEmptyBackgroundWording(prompt: string): string {
  return prompt
    .replace(/\bno (people|person|persons|characters?|humans?|human figures?|figures?|silhouettes?)\b/gi, "")
    .replace(/\bwithout (people|person|characters?|humans?)\b/gi, "")
    .replace(/\b(uninhabited|unoccupied|deserted|empty of people)\b/gi, "")
    .replace(/\bempty\b/gi, "")
    .replace(/\s*,\s*(?=,)/g, ", ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,]+|[\s,]+$/g, "");
}

/**
 * CG 缺提示词时的兜底正文（纯函数，供单测）：用场景自己的 bgPrompt（英文环境描述，剥掉"空镜"措辞）
 * 加地点/氛围/时间（中文情绪线索），再补一句"人物在场、电影感构图"。
 * 目标不是比模型写得好，而是让 11 张 CG 各不相同、至少是"这一场戏"，而不是同一张画风图。
 */
export function cgFallbackPromptBody(scene: { location?: string; atmosphere?: string; time?: string; bgPrompt?: string }): string {
  const env = stripEmptyBackgroundWording((scene.bgPrompt || "").trim());
  const context = [scene.location, scene.atmosphere, scene.time].filter((s) => !!s && String(s).trim()).join("；");
  return [
    "Anime-style cinematic key visual of this exact scene",
    env ? ` — environment: ${env}` : "",
    context ? `. Scene context: ${context}` : "",
    ", the characters are present and acting out the moment, dramatic composition, 16:9 cinematic framing",
  ].join("");
}

/** 本次任务对应的生成参数摘要（不写入 prompt：调用方可能只改反馈词，内容复用由调用方决定） */
function imageMetaForTask(
  task: ImageTask,
  cfg: ApiConfig | undefined,
  negativePrompt: string | undefined,
  transparent = false,
): ImageArtifactMeta {
  return {
    v: 1,
    adapter: cfg?.adapter ?? null,
    model: cfg?.model ?? null,
    seed: typeof task.seed === "number" ? task.seed : null,
    negativePrompt: negativePrompt?.trim() ? negativePrompt : null,
    promptVersion: task.promptVersion ?? 0,
    width: task.width,
    height: task.height,
    transparent,
  };
}

/**
 * 期望的旁路参数摘要：**除 runImageTask 自身以外**所有拿 meta 判「这张图还算不算数」的地方都必须走这里
 * （单章裁剪 expectedCharacterMetas / 物品、generateImages 的缓存命中扫描）。
 *
 * 为什么必须收口：`transparent` 标记与负面词都随「本次是否走透明底」变化（见 runImageTask 的 transparentBg），
 * 而这些扫描若按 transparent=false + 原负面词去比对，一张**刚生成好的透明底图**会被判成
 * 「生成参数不一致」→ 重新生成——恰好把该功能想省下的那次付费调用又原样烧回去，
 * 而且日志里只会看到一句「参数不一致」，看不出是判定口径分叉。
 * （导出供单测直接断言「盘上 meta == 扫描期望值」。）
 */
export function expectedImageMetaForTask(
  task: ImageTask,
  cfg: ApiConfig | undefined,
  negativePrompt: string | undefined,
): ImageArtifactMeta {
  const transparent = resolveTransparentBackground(cfg, task);
  return imageMetaForTask(task, cfg, effectiveNegative(task, negativePrompt, transparent), transparent);
}

export function imageMetaMatches(meta: ImageArtifactMeta, expected: ImageArtifactMeta): boolean {
  return meta.v === expected.v
    && meta.adapter === expected.adapter
    && meta.model === expected.model
    && meta.seed === expected.seed
    // 提示词版本：只有任务自己带版本号时才比较——分镜/角色基准图升级提示词约束后必须重画，
    // 其余任务（无版本号）存量 meta 缺该字段，按 0 兜底后与期望一致，缓存继续复用（不额外计费）。
    && (expected.promptVersion === 0 || (meta.promptVersion ?? 0) === expected.promptVersion)
    // 期望值没有负面词（如背景/CG，且用户未配置）时不比较，避免单素材重生成后的旧缓存被误判参数不符而重复付费；
    // 期望值有负面词时必须一致：人物任务现在带「防半身/裁切」构图负面词，旧的无负面词记录必须视为未命中重画。
    && (expected.negativePrompt === null || meta.negativePrompt === expected.negativePrompt)
    // 透明底：只有「本次需要透明底，而缓存按非透明底生成」才失效重画——
    // 反向（缓存按透明底请求生成、本次线路已被实测否决/开关关闭）不构成失效：
    // 该图要么 API 直接回执了 alpha、要么已过本地抠图，产物始终可用，把它作废只会白烧一次付费调用
    // （实测案例：一次运行中途的否决记录/开关翻转曾让另一运行的 44 张已付费图整批判废重画）。
    && !((expected.transparent ?? false) === true && (meta.transparent ?? false) === false)
    && meta.width === expected.width
    && meta.height === expected.height;
}

/** 命中校验：无 meta（旧缓存）视为命中以兼容存量；meta 参数不一致 → 缓存作废重生成。 */
function identityReferenceFingerprint(references: ImageReference[]): string {
  const identities = references.filter((reference) => reference.role === "identity").map(rawReferenceBase64);
  return contentHash64(JSON.stringify(identities));
}

export async function cachedImageMetaMatches(
  path: string, expected: ImageArtifactMeta, references?: () => Promise<ImageReference[]>,
): Promise<boolean> {
  let meta: Partial<ImageArtifactMeta>;
  try {
    const { text } = await tauri.readTextFile(`${path}.meta.json`);
    meta = JSON.parse(text) as Partial<ImageArtifactMeta>;
  } catch {
    return true;
  }
  if (meta?.v !== 1) return true;
  if (!imageMetaMatches(meta as ImageArtifactMeta, expected)) {
    // 期望透明底、而旧记录按非透明底生成的：**只有 transparent 这一个方向不一致**时（其余字段
    // 必须逐项一致），若成品**实测已有真透明像素**（本次/历史运行中线路曾直接回执 alpha），
    // 复用成品不再重画——透明开关统一翻转时，这批已付费图不该整批判废。
    if ((expected.transparent ?? false) && !(meta.transparent ?? false)
      && imageMetaMatches({ ...(meta as ImageArtifactMeta), transparent: true }, expected)) {
      try {
        const raw = await tauri.readFileBase64(path);
        const stats = pngAlphaStats(raw);
        if (stats.hasAlphaChannel && stats.decoded && !transparentBackgroundIgnored(stats)) return true;
      } catch {
        /* 读取/解析失败：按失效处理，走重画 */
      }
    }
    return false;
  }
  if (meta.identityFingerprint === undefined) return true;
  if (!references) return false;
  try {
    return meta.identityFingerprint === identityReferenceFingerprint(await references());
  } catch {
    return false; // A missing upstream identity must not validate a dependent image.
  }
}

async function writeImageArtifactMeta(path: string, meta: ImageArtifactMeta): Promise<void> {
  try {
    await tauri.writeTextFile(`${path}.meta.json`, JSON.stringify(meta));
  } catch (e) {
    // 旁路元数据写失败不影响出图：下次命中按旧缓存处理，仅记录
    logger.warn("images", "缓存参数旁路元数据写入失败（下次命中按旧缓存处理）", { path, error: errMsg(e) });
  }
}

async function retireImageCacheVariants(cacheDir: string, fileName: string, keepPath: string): Promise<void> {
  const stem = stripImageExt(fileName);
  const recoveryDir = `${cacheDir}/superseded`;
  for (const ext of IMAGE_EXTS) {
    const candidate = `${cacheDir}/${stem}.${ext}`;
    if (candidate === keepPath) continue;
    try {
      if (!(await tauri.pathExists(candidate))) continue;
      await moveToRecovery(candidate, recoveryDir);
      const metaPath = `${candidate}.meta.json`;
      if (await tauri.pathExists(metaPath)) await moveToRecovery(metaPath, recoveryDir);
    } catch (error) {
      logger.warn("images", "旧格式图片缓存回收失败", { path: candidate, error: errMsg(error) });
    }
  }
}

/* ---------- B71：按真实字节签名修正扩展名 ----------
 * API 可能按内容而非请求 mime 返回 JPEG/WebP，旧实现固定按 mime 写 `.png`，
 * 落盘扩展名与内容不一致（`.png` 装 JPEG），WebView/游戏引擎按扩展名解码会失败。 */

/** 按 base64 字节魔数识别真实图片格式（PNG/JPEG/WebP/GIF）；识别不出返回 null。 */
/** 用真实字节签名改写文件扩展名；未知签名保持原扩展名（保底不破坏现有命名）。 */
export function withDetectedExt(path: string, dataB64: string): string {
  const ext = detectedImageExtension(dataB64);
  if (!ext) return path;
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  return dot > slash ? `${path.slice(0, dot)}.${ext}` : `${path}.${ext}`;
}

/** 执行单个图像任务（管线批处理与单素材重生成共用） */
export async function runImageTask(
  cfg: ApiConfig | undefined,
  task: ImageTask,
  cacheRoot: string,
  log: (ev: PipelineEvent) => void,
  opts: ImageRunOptions = {},
): Promise<string | null> {
  /** 协作式中止：已中止则整任务直接跳过（管线会统一给出中止说明，这里不重复刷日志） */
  const aborted = (): boolean => opts.isAborted?.() === true;
  if (aborted()) return null;
  /**
   * 有效负面词（本次任务的唯一口径）：调用方没传就用 DEFAULT_NEGATIVE。
   *
   * 为什么默认值必须写在这里而不是各调用方：负面词是缓存命中判据的一部分
   * （`<图>.meta.json` 的 negativePrompt，见 imageMetaForTask / imageMetaMatches），
   * 而**未传**会被元数据写成 null、与主管线期望的 DEFAULT_NEGATIVE 不相等 →
   * 该图被判「生成参数不一致」重新生成。单张重生成（regenerate.ts）/ 图片小说（imageStory.ts）
   * 这两条路径此前正是漏传者：用户点一次「重新生成」= 这张已付费的图下次跑主管线时再画一次，
   * 第三次才稳定命中。默认值收口到执行侧后，「调用方忘了传」在结构上不再可能。
   * 下面所有内部引用都必须走这个变量，不能再读 opts.negativePrompt（否则两处口径又会分叉）。
   */
  const resolvedNegative = opts.negativePrompt ?? DEFAULT_NEGATIVE;
  /**
   * 本次是否走「模型侧透明底」：**一次性定死**（提示词、负面词、请求参数、回执校验、缓存 meta 全用它），
   * 避免中途口径漂移——否决集合只在本任务回退时写入，本任务自身不再重算。
   * noTransparentBackground 是回退递归调用带进来的内部开关（见下方回执校验）。
   */
  const transparentBg = opts.noTransparentBackground !== true && resolveTransparentBackground(cfg, task);
  /** 本次真正用的提示词（透明底版 / 绿幕版二选一） */
  const taskPrompt = transparentBg ? (task.transparentPrompt as string) : task.prompt;
  /** 本次真正用的负面词（透明底模式下已剔掉「排除纯色背景」词） */
  const taskNegative = effectiveNegative(task, resolvedNegative, transparentBg);
  const cacheDir = cacheDirFor(cacheRoot, "images");
  await tauri.mkdirAll(cacheDir);
  let path: string | null = null;
  let source = "";
  let resolvedReferences: ImageReference[] = [];
  let materialReference: ImageReference | undefined;
  /**
   * 本次是否**真的**把 background=transparent 发出去过：只有 generateImage 这条通道会带该参数，
   * 编辑端点（/images/edits）与脸部合成不会。回执校验必须看这个标志而不是 transparentBg——
   * 否则表情差分走编辑端点时（它根本没带参数）会被误判成「线路忽略了透明底」：
   * 白告警一次、把该线路记入否决集合（污染本次运行后续所有图），还多烧一次回退重画。
   */
  let transparentRequested = false;
  const fallbackFromTransparent = async (detail: string): Promise<string | null> => {
    warnTransparentUnsupported(cfg, log, detail);
    return runImageTask(cfg, task, cacheRoot, log, {
      ...opts, force: true, noTransparentBackground: true,
    });
  };

  // 视觉守门三视图复用：角色三视图已在视觉守门确认过（approved）→ 直接复用其图，不重复生成。
  // 视觉守门流程已生成并确认 threeview_<id>.png，此处作为最终素材直接引用，避免每轮重生成。
  // 仅「非强制重生成」时复用；force=true（用户主动重生成三视图）时仍走正常生成级联。
  if (task.kind === "threeview" && task.characterId && !opts.force) {
    const approvedBible = opts.visualBible?.status === "approved" ? opts.visualBible : undefined;
    const charBible = approvedBible?.characters?.[task.characterId];
    if (charBible?.threeViewPath && opts.outputDir) {
      const biblePath = `${opts.outputDir.replace(/[\\/]$/, "").replace(/\\/g, "/")}/.novel2vn/visual-bible/${charBible.threeViewPath}`;
      if (await tauri.pathExists(biblePath).catch(() => false)) {
        return biblePath;
      }
    }
  }

  const cached = opts.force ? null : await cacheHit(cacheDir, task.fileName);
  if (cached) {
    // B69：旁路参数校验（模型/种子/负面词/尺寸）。无 cfg 时无法重新生成，跳过校验保持旧行为。
    const metaOk = !cfg || await cachedImageMetaMatches(cached, imageMetaForTask(task, cfg, taskNegative, transparentBg),
      () => resolveImageTaskReferences(task, {
        outputDir: opts.outputDir ?? cacheRoot.replace(/[\\/]\.novel2vn[\\/]cache[\\/]?$/, ""),
        imageCacheDir: cacheDir,
        visualBible: opts.visualBible, figureBase: opts.figureBase, styleAnchorPath: opts.styleAnchorPath,
      }));
    if (!metaOk) {
      logger.info("images", "缓存图生成参数（模型/种子/负面词/尺寸）与当前任务不一致，重新生成", {
        id: task.id,
        fileName: task.fileName,
      });
    } else if (task.width > 0 && task.height > 0) {
      // 尺寸校验：缓存图尺寸与要求不一致（如旧竖屏背景）→ 视为缓存失效重新生成。
      // #1489：三态判定——只有「确实解析出尺寸且不符」才删图重生成；
      // 「解析不出」（大 EXIF/ICC 的 JPEG 文件头超出读取上限、Web 端读取失败等）不再删图，
      // 否则已付费的图会被反复删除重画（旧实现把两种情形都当 false）。
      const sizeState = await tauri.imageSizeMatches(cached, task.width, task.height).catch((): "unknown" => "unknown");
      if (sizeState === "ok" || sizeState === "unknown") {
        path = cached;
        source = "缓存";
        if (sizeState === "unknown") {
          logger.info("images", "缓存图尺寸无法解析，按合格复用（不删图）", { id: task.id, fileName: task.fileName });
        }
        logger.debug("images", "图像命中缓存", { id: task.id, fileName: task.fileName });
      } else {
        // 尺寸确实不符：先重新生成，成品发布后再回收旧图——若本次生成失败/被中止，
        // 旧图仍在，缓存映射不会指向一个已被删除的文件。
        logger.info("images", "缓存图尺寸与要求不符，重新生成", { id: task.id, fileName: task.fileName, want: `${task.width}x${task.height}` });
        // 继续走下方生成分支（path 仍为 null）
      }
    } else {
      path = cached;
      source = "缓存";
      logger.debug("images", "图像命中缓存", { id: task.id, fileName: task.fileName });
    }
  }
  // 缓存未命中/缓存已作废 → 用户素材或 AI 生成
  if (!path) {
    // 已中止：连素材拷贝与「生成中」日志都不再发起
    if (aborted()) return null;
    const mat = findMaterial(opts.materials ?? [], task);
    if (mat) {
      const useAsItemReference = !!cfg && task.kind === "item" && opts.visualBible?.status === "approved";
      if (useAsItemReference) {
        const resolvedMaterial = await fileReference(mat.path, "identity", `Item material for ${task.id}`);
        materialReference = {
          ...resolvedMaterial,
          mime: mat.mime.startsWith("image/") ? mat.mime : resolvedMaterial.mime,
        };
      } else {
        // B71：素材真实字节可能是 JPEG/WebP，落盘后按魔数改名为正确扩展名，避免 `.png` 装 JPEG。
        const copiedPath = `${cacheDir}/${task.fileName}`;
        await copyMaterial(mat, copiedPath);
        let finalPath = copiedPath;
        try {
          finalPath = withDetectedExt(copiedPath, await tauri.readFileBase64(copiedPath));
          if (finalPath !== copiedPath) {
            await tauri.copyFile(copiedPath, finalPath);
            await tauri.removePath(copiedPath).catch(() => {});
          }
        } catch {
          /* 读取失败保底用原路径（内容仍可用） */
        }
        path = finalPath;
        source = `用户素材 ${mat.name}`;
      }
    }
    if (!path) {
      log({ step: "图像", message: `生成中：${task.usage}`, level: "info", at: Date.now() });
      if (!cfg) {
        log({
          step: "图像",
          message: `未配置图像 API，跳过：${task.usage}（可先在「API 配置」页添加）`,
          level: "warn",
          at: Date.now(),
        });
        return null;
      }
      const generationTask = materialReference
        ? { ...task, references: [materialReference, ...(task.references ?? [])] }
        : task;
      resolvedReferences = await resolveImageTaskReferences(generationTask, {
        outputDir: opts.outputDir ?? cacheRoot.replace(/[\\/]\.novel2vn[\\/]cache[\\/]?$/, ""),
        imageCacheDir: cacheDir,
        visualBible: opts.visualBible,
        figureBase: opts.figureBase,
        styleAnchorPath: opts.styleAnchorPath,
      });
      // 分镜无人物参考图时必须显式告警：静默纯文生图是"人物跨图漂移"的最差结果，
      // 用户只会看到"人物怎么每张都不一样"，看不到任何提示（图片小说里三视图/基准图缺失最常见）。
      // 覆盖两种成因：① 构建期三层兜底都没推出角色（构建期已聚合告警过）；
      //             ② 推出了角色但基准图没生成/读不到（refFromTask 存在却拿不到 identity）。
      if (task.kind === "shot" && !resolvedReferences.some((reference) => reference.role === "identity")) {
        const missing = shotCharacterIdsOf(task);
        logger.warn("images", "分镜没有可用的人物参考图，将退化为纯文本生图（人物一致性无法保证）", {
          id: task.id,
          characters: missing,
          cause: missing.length ? "baseline-missing" : "no-cast-resolved",
        });
        log({
          step: "图像",
          message: `该分镜没有人物参考图（${
            missing.length
              ? `出场角色 ${missing.join("、")} 的基准图缺失或未生成`
              : "构建期未能确定出场角色：分镜未标注 characters，场景出场表也为空"
          }），已退化为纯文本生图，人物一致性无法保证：${task.usage}`,
          level: "warn",
          at: Date.now(),
        });
      }
      const capabilities = resolveImageModelCapabilities(cfg);
      if (capabilities.maxReferenceImages === 1
        && resolvedReferences.some((reference) => reference.role === "identity")
        && resolvedReferences.some((reference) => reference.role === "style" && reference.required === false)) {
        log({
          step: "图像",
          message: `模型仅支持单参考图：${task.usage} 使用已批准的人物身份图，画风由已批准的风格文字约束`,
          level: "info",
          at: Date.now(),
        });
      }
      // 参考图增强：有参考图且配置了多模态模型时，先把参考图描述成文字合入提示词。
      // 只提取风格要素（色盘/线条/光影/笔触），不提取人物特征，避免风格参考图污染角色一致性。
      let finalPrompt = taskPrompt;
      if (opts.visionCfg?.apiKey && resolvedReferences.length && finalPrompt) {
        const referenceBlocks: string[] = [];
        for (const reference of resolvedReferences) {
          if (!reference.dataB64) continue;
          // 已中止：不再调用视觉模型描述参考图（每个参考图一次付费调用）
          if (aborted()) return null;
          try {
            let description = await describeReferenceImageCached(opts.visionCfg, reference.dataB64);
            if (description) {
              // 对 style 参考图额外过滤人物相关词，只保留纯风格关键字
              if (reference.role === "style") {
                description = filterStyleOnlyFromDescription(description);
              }
              const roleLabel = reference.role === "style" ? "全局风格参考图" : reference.role === "identity" ? "人物身份参考图" : "参考图";
              referenceBlocks.push(`[${roleLabel}] ${description}`);
              log({
                step: "图像",
                message: `已按参考图描述增强提示词：${task.usage}（${roleLabel}）`,
                level: "info",
                at: Date.now(),
              });
            }
          } catch (e) {
            // 视觉描述是可选增强：失败（尤其 429 限流）静默降级为按原提示词生成，
            // 避免每个任务反复刷 warn 且浪费视觉通道配额。
            const status = typeof (e as { status?: number }).status === "number" ? (e as { status?: number }).status : undefined;
            const isRateLimited = status === 429;
            log({
              step: "图像",
              message: isRateLimited
                ? `参考图描述被限流，按原提示词生成：${task.usage}`
                : `参考图描述失败，按原提示词生成：${task.usage}（${errMsg(e).slice(0, 100)}）`,
              level: isRateLimited ? "info" : "warn",
              at: Date.now(),
            });
          }
        }
        if (referenceBlocks.length) {
          // 合并成单一提示词：主体描述在前，参考图描述作为附加约束；避免「风格段 + 主体段」两头式 prompt
          finalPrompt = `${finalPrompt}, ${referenceBlocks.join(", ")}`;
        }
      }
      // 部分图像服务对提示词长度有硬限制（如 MiniMax image-01：prompt ≤1500 字符）。
      // 按已知上限主动压缩（绿幕/背景约束后缀优先保留），避免每个任务先白失败一次。
      const promptLimit = imagePromptLimitFor(cfg);
      if (promptLimit > 0 && finalPrompt.length > promptLimit) {
        logger.info("images", "提示词超长，已按服务端上限压缩", {
          id: task.id,
          from: finalPrompt.length,
          to: promptLimit,
        });
        finalPrompt = fitImagePrompt(finalPrompt, promptLimit);
      }
      // 生成失败自动重试：分类驱动 + 内容审查自动改写提示词 + 递增间隔（1s→10s→20s→…→60s 封顶）
      const retryCount = Math.max(0, opts.retryCount ?? 3) - 1;
      let img: { dataB64: string; mime: string } = { dataB64: "", mime: "" };
      // #1086 脸部局部合成差分（默认关闭）：task.faceComposite === true 才走；
      // 按 rig.crop 裁脸重绘表情并合成回原图（身体/alpha 冻结，合成后过 #1084 核验）。
      // 缺省/false 走现有整张生成旧路径；失败显式抛错（可单张重试），仅 faceCompositeFallback 才回退旧路径。
      let composited = false;
      if (task.faceComposite === true && !aborted()) {
        const basePath = task.refFromTask ? opts.figureBase?.[task.refFromTask] : undefined;
        const projectDir = opts.outputDir ?? cacheRoot.replace(/[\\/]\.novel2vn[\\/]cache[\\/]?$/, "");
        try {
          const out = await runFaceCompositeTask({
            task,
            basePath,
            outputDir: projectDir,
            imageCfg: cfg!,
            visionCfg: opts.visionCfg,
            faceEditPrompt: expressionEditPrompt(task),
            log,
          });
          img = { dataB64: out.dataB64, mime: "image/png" };
          composited = true;
          log({
            step: "图像",
            message: `表情差分走脸部合成（身体/alpha 冻结，已过像素核验）：${task.usage}`,
            level: "info",
            at: Date.now(),
          });
        } catch (e) {
          if (!task.faceCompositeFallback) throw e;
          logger.warn("images", "脸部合成失败，按开关回退整张生成旧路径", { id: task.id, error: errMsg(e).slice(0, 200) });
          log({
            step: "图像",
            message: `脸部合成不可用，改用整张生成旧路径：${task.usage}（${errMsg(e).slice(0, 80)}）`,
            level: "warn",
            at: Date.now(),
          });
        }
      }
      // 表情差分编辑模式（仅 GPT-Image 系）：以现有立绘为原图只改表情，姿势/构图/服装保持一致。
      // 其他线路不支持编辑端点 → 直接走原路径；编辑失败 → 回退参考图生图（不影响出图）。
      // #1086 脸部合成已成功时跳过（composited 优先）。
      let edited = false;
      if (task.editVariant === "expression" && !composited && supportsImageEdits(cfg?.model) && !aborted()) {
        const basePath = task.refFromTask ? opts.figureBase?.[task.refFromTask] : undefined;
        if (basePath && (await tauri.pathExists(basePath).catch(() => false))) {
          try {
            const baseB64 = await tauri.readFileBase64(basePath);
            const editPrompt = expressionEditPrompt(task);
            const variant = await editImageVariant(cfg!, {
              prompt: editPrompt,
              imageB64: baseB64,
              imageMime: imageMimeForPath(basePath),
              width: task.width,
              height: task.height,
            });
            // #1612 编辑端点不带 background 参数：部分中转把透明底压成黑/白不透明图。
            // 编辑路径不设 transparentRequested，透明底回执校验不会兜底——这种结果硬抠深色底
            // 会吃掉深色衣物（与 Rust/Web 的 skip-dark 同因，实测差分腰下服装被抠空）。
            // 首选修复：**绿幕基准重编辑**——把透明基准合成到纯绿底再编辑（编辑保身份、回执保留
            // 绿底），落盘后由 ensureCutout 色度键抠绿（绿与深色衣物可分）；合成失败才退纯生图。
            const variantStats = pngAlphaStats(variant.dataB64);
            if (transparentBg && transparentBackgroundIgnored(variantStats)) {
              const greenBase = compositeSolidColor(baseB64, [0, 255, 0]);
              if (greenBase) {
                const greenVariant = await editImageVariant(cfg!, {
                  prompt: editPrompt,
                  imageB64: greenBase,
                  imageMime: "image/png",
                  width: task.width,
                  height: task.height,
                });
                img = { dataB64: greenVariant.dataB64, mime: greenVariant.mime };
                edited = true;
                logger.warn("images", "表情编辑回执丢失透明底，已用绿幕基准重编辑", { id: task.id });
                log({
                  step: "图像",
                  message: `编辑回执不透明（硬抠会伤深色衣物），已用绿幕基准重编辑（保身份+色度键）：${task.usage}`,
                  level: "warn",
                  at: Date.now(),
                });
              } else {
                logger.warn("images", "表情编辑回执丢失透明底，绿幕合成失败，回退生图", { id: task.id });
                log({
                  step: "图像",
                  message: `编辑回执不透明且绿幕合成失败，改用透明底生图：${task.usage}`,
                  level: "warn",
                  at: Date.now(),
                });
              }
            } else {
              img = { dataB64: variant.dataB64, mime: variant.mime };
              edited = true;
              log({
                step: "图像",
                message: `表情差分走编辑模式（只改表情，姿势/构图保持）：${task.usage}`,
                level: "info",
                at: Date.now(),
              });
            }
          } catch (e) {
            logger.warn("images", "表情差分编辑模式失败，回退参考图生图", { id: task.id, error: errMsg(e).slice(0, 200) });
            log({
              step: "图像",
              message: `编辑模式不可用，改用参考图生图：${task.usage}（${errMsg(e).slice(0, 80)}）`,
              level: "warn",
              at: Date.now(),
            });
          }
        }
      }
      // 分镜/CG 参考图编辑模式（仅 GPT-Image 系）：以角色三视图/基准图作输入走 /images/edits，按场景提示词画**新场景**。
      // 官方一致性两步法第 ② 步（先 generate 一张角色参考图，之后每张用 images.edit 带它出画）——这是锁人物最有效的通道：
      // ① /images/generations 官方不接受参考图（universal.ts 已拦截），edit 是唯一能带图出画的端点；
      // ② 提示词里已重复角色固定外貌（buildShotPrompt/buildCgPrompt 的 appearance lock）+ shotEditPrompt/sceneEditPrompt 的「不要重新设计角色」。
      // 不支持编辑端点的线路/编辑失败 → 回退参考图生图（人物一致性由提示词外貌锁定兜底），不影响出图。
      // editVariant "shot"（分镜）与 "scene"（立绘版 CG）共用同一实现，仅日志文案区分。
      if ((task.editVariant === "shot" || task.editVariant === "scene") && !composited && supportsImageEdits(cfg?.model) && !aborted()) {
        const identityReferences = resolvedReferences.filter((reference) => reference.role === "identity");
        if (identityReferences.length) {
          try {
            img = await editImageWithReferences(
              cfg!,
              { prompt: task.editVariant === "scene" ? sceneEditPrompt(task) : shotEditPrompt(task), width: task.width, height: task.height },
              identityReferences,
            );
            edited = true;
            if (task.editVariant === "scene") {
              log({
                step: "图像",
                message: `CG 走参考图编辑模式（以角色三视图锁人物一致性，${identityReferences.length} 张参考图）：${task.usage}`,
                level: "info",
                at: Date.now(),
              });
            } else {
              log({
                step: "图像",
                message: `分镜走参考图编辑模式（以角色基准图锁人物一致性，${identityReferences.length} 张参考图）：${task.usage}`,
                level: "info",
                at: Date.now(),
              });
            }
          } catch (e) {
            logger.warn("images", task.editVariant === "scene" ? "CG 编辑模式失败，回退参考图生图" : "分镜编辑模式失败，回退参考图生图", { id: task.id, error: errMsg(e).slice(0, 200) });
            log({
              step: "图像",
              message: `编辑模式不可用，改用参考图生图：${task.usage}（${errMsg(e).slice(0, 80)}）`,
              level: "warn",
              at: Date.now(),
            });
          }
        }
      }
      let prompt = finalPrompt;
      // 内容审查改写阶梯：0=原提示词 → 1=规则改写 → 2=LLM 语义改写 → 3=追加全年龄安全后缀
      let moderationStage = 0;
      // 提示词超长压缩：服务端报错携带上限时按上限压缩重试 1 次（覆盖未预设上限的服务）
      let promptFitted = false;
      for (let attempt = 0; !edited && !composited; attempt++) {
        // 已中止：不再发起新的付费生成请求（本书最主要的花钱点）
        if (aborted()) return null;
        try {
          img = await generateImage(cfg, prompt, {
            references: resolvedReferences,
            size: `${task.width}x${task.height}`,
            seed: task.seed,
            negativePrompt: taskNegative,
            transparentBackground: transparentBg,
          });
          // 只有这条通道真的把参数发出去了（编辑端点/脸部合成都不会带）：回执校验据此判定
          transparentRequested = transparentBg;
          break;
        } catch (e) {
          // 已中止：不再做提示词改写/退避重试等任何后续（每次都是新的付费调用）
          if (aborted()) return null;
          const status = typeof (e as { status?: number }).status === "number" ? (e as { status?: number }).status : undefined;
          const rawMessage = e instanceof Error ? e.message : String(e);
          const cls = classifyError(e, status);
          if (transparentBg && cls !== "auth" && cls !== "content_moderation" && cls !== "aborted"
            && rejectsTransparentParameter(status, rawMessage)) {
            return fallbackFromTransparent(`服务端拒绝透明底参数（${rawMessage.slice(0, 160)}）`);
          }

          // 提示词超长（如「prompt length must be less than 1500」）：按服务端上限压缩重试 1 次
          const limit = promptLimitFromError(rawMessage);
          if (limit > 0 && !promptFitted) {
            // #1561：必须确认**真的压短了**才重试。fitImagePrompt 在 prompt.length <= maxChars 时
            // 原样返回（:1421），而服务端的「长度」可能是 token 或 UTF-8 字节，与我们数的 JS 字符不同口径——
            // 中文提示词按字节算时服务端的上限数字会大于我们的字符数，于是这里会**原样重发同一个请求**：
            // 一次注定同样失败的付费调用。与预算升级阶梯的 `next <= budget` 守卫同一个道理。
            const fitted = fitImagePrompt(prompt, limit);
            if (fitted.length < prompt.length) {
              prompt = fitted;
              promptFitted = true;
              log({
                step: "图像",
                message: `提示词超长（服务端上限 ${limit} 字符），已压缩重试：${task.usage}`,
                level: "warn",
                at: Date.now(),
              });
              continue;
            }
            log({
              step: "图像",
              message: `提示词超长，但按 ${limit} 压缩后没有变短（疑为 token/字节与字符口径不同），不重发以免白烧一次调用：${task.usage}`,
              level: "warn",
              at: Date.now(),
            });
          }

          // 线路不接受带参考图的请求：重试/改写都不会成功，静默丢参考图又会破坏角色一致性
          // → 直接失败并给出可执行的修复提示（重新探测该线路的图像能力 / 换线路）。
          if (e instanceof ReferenceImageError && e.code === "REFERENCE_UNSUPPORTED" && resolvedReferences.length > 0) {
            log({
              step: "图像",
              message: `生成失败（当前线路不接受参考图）：${task.usage}。${referenceRouteRejection(rawMessage) ?? errMsg(e)}`,
              level: "error",
              at: Date.now(),
            });
            throw e;
          }

          // 内容审查：阶梯式改写提示词重试，最大化过审概率（严格模型连「战斗」「剑」都拒）
          if (cls === "content_moderation" && moderationStage < 3) {
            moderationStage++;
            // #1563：记录本阶改写前的提示词，用于判定「有没有推进」。appendSafeStyleSuffix 自 #1560 起
            // 幂等，于是第 2 阶在「未配置安全改写 LLM」或「LLM 返回空」时会变成空操作——
            // 那时 continue 重发的是与上一阶**逐字节相同**的请求，必定同样被拒，纯粹烧掉一次付费图像调用。
            // （与 #1562 在 visualBible 修的是同一个坑，但那是另一份阶梯实现。）
            const promptBeforeStage = prompt;
            if (moderationStage === 1) {
              // 第 1 阶：规则改写（快、零成本）；规则没命中时若配了文本 LLM 则顺带完成第 2 阶改写
              const { prompt: safe, replaced } = sanitizePrompt(finalPrompt);
              prompt = safe;
              if (replaced === 0 || safe === finalPrompt) {
                if (opts.safeRewriteCfg?.apiKey) {
                  const llmSafe = await safeRewritePrompt(opts.safeRewriteCfg, finalPrompt);
                  if (llmSafe) {
                    prompt = llmSafe;
                    moderationStage = 2;
                  } else {
                    prompt = appendSafeStyleSuffix(safe);
                  }
                } else {
                  prompt = appendSafeStyleSuffix(safe);
                }
              }
            } else if (moderationStage === 2) {
              // 第 2 阶：LLM 语义改写（对暴力/裸露词更可靠）
              const llmSafe = opts.safeRewriteCfg?.apiKey ? await safeRewritePrompt(opts.safeRewriteCfg, prompt) : null;
              if (llmSafe) {
                prompt = llmSafe;
              } else {
                prompt = appendSafeStyleSuffix(prompt);
                moderationStage = 3;
              }
            } else {
              // 第 3 阶：追加全年龄安全后缀
              prompt = appendSafeStyleSuffix(prompt);
            }
            if (prompt === promptBeforeStage) {
              // 没推进：再发一次是同一个请求，纯烧钱。落到下面的「用尽」分支抛出。
              log({
                step: "图像",
                message: `内容审查改写未推进（第 ${moderationStage} 阶提示词无变化），不再重发以免白烧一次调用：${task.usage}`,
                level: "warn",
                at: Date.now(),
              });
            } else {
              log({
                step: "图像",
                message: `检测到内容审查，已改写提示词重试（第 ${moderationStage} 阶）：${task.usage}`,
                level: "warn",
                at: Date.now(),
              });
              continue;
            }
          }

          // 内容审查改写全部用尽后仍失败 → 抛出（不再白烧钱）
          if (cls === "content_moderation") {
            log({
              step: "图像",
              message: `生成失败（内容审查，改写后仍失败）：${task.usage}（${errMsg(e).slice(0, 120)}）`,
              level: "error",
              at: Date.now(),
            });
            throw e;
          }
          if (cls === "auth" || cls === "invalid_param" || cls === "aborted") {
            log({
              step: "图像",
              message: `生成失败（${cls}）：${task.usage}（${errMsg(e).slice(0, 120)}）`,
              level: "error",
              at: Date.now(),
            });
            throw e;
          }
          if (attempt >= retryCount) {
            log({
              step: "图像",
              message: `生成失败（已重试耗尽）：${task.usage}（${errMsg(e).slice(0, 120)}）`,
              level: "error",
              at: Date.now(),
            });
            throw e;
          }
          // 网络/限流/未知 → 递增退避重试（首次 1s、二次 10s、之后每次 +10s，封顶 60s）
          const delay = attempt === 0 ? 1000 : Math.min(60_000, attempt * 10_000);
          log({
            step: "图像",
            message: `生成失败，${delay / 1000}s 后重试（${attempt + 1}/${retryCount}）：${task.usage}（${errMsg(e).slice(0, 100)}）`,
            level: "warn",
            at: Date.now(),
          });
          // 退避期间分段检查中止，避免最长 60s 的无效等待
          const resumeAt = Date.now() + delay;
          while (!aborted() && Date.now() < resumeAt) {
            await new Promise((r) => setTimeout(r, Math.min(250, resumeAt - Date.now())));
          }
          if (aborted()) return null;
        }
      }
      // B71：优先按真实字节签名落扩展名（API 常忽略请求 mime 返回 jpeg/webp）；识别不出再按响应 mime 兜底
      const detected = detectedImageExtension(img.dataB64);
      const file = detected
        ? withDetectedExt(task.fileName, img.dataB64)
        : task.fileName.replace(/\.png$/, `.${img.mime.includes("jpeg") ? "jpg" : "png"}`);
      // #1580 同族：单张素材体积闸门（对照抠图入口的 CUTOUT_MAX_INPUT_B64_BYTES）。
      // 为什么必须在落盘前拦：中转线路可能把 1024² 的请求返回成 4K 无损 PNG，
      // 而这张图会被写进 assets.json → 组装 → zip 全链路搬运，Web 端还会在缩略图/预览里整张解码；
      // 多张叠加直接把项目目录撑爆，日志却显示"生成成功"。
      // 超限**记为失败项**（抛出，由调用方登记到失败清单可逐条重试），不落盘、不进映射。
      assertImageSizeWithinLimit(img.dataB64, task, opts.maxImageBytes);
      // 在发布到正式缓存之前检查原始回执。回退失败或中止时，旧成品和元数据保持完整，
      // 未通过透明底检查的候选图也不会被后续运行误当作无元数据的旧缓存。
      if (transparentRequested) {
        const stats = pngAlphaStats(img.dataB64);
        if (transparentBackgroundIgnored(stats)) {
          if (aborted()) {
            const lineKey = transparentLineKey(cfg);
            if (lineKey) transparentUnsupportedLines.add(lineKey);
            // 已付费的在途结果必须保留，但未经透明底验证的候选图不能覆盖正式缓存。
            const recoveryDir = `${cacheRoot}/unvalidated/images`;
            await tauri.mkdirAll(recoveryDir);
            const recoveryPath = `${recoveryDir}/${Date.now()}-${Math.random().toString(36).slice(2)}-${file}`;
            await tauri.writeFileBase64(recoveryPath, img.dataB64);
            log({ step: "图像", message: `已中止，未通过透明底校验的在途图片已单独保存：${recoveryPath}`, level: "warn", at: Date.now() });
            return null;
          }
          return fallbackFromTransparent(`返回的图没有透明像素（颜色类型 ${stats.colorType ?? "非 PNG"}，alpha<250 像素占比 ${
            stats.translucentRatio === null ? "未知" : `${(stats.translucentRatio * 100).toFixed(2)}%`
          }）`);
        }
      }
      path = `${cacheDir}/${file}`;
      await tauri.writeFileBase64(path, img.dataB64);
      source = "AI 生成";
    }
  }

  // 立绘/动作/物品图自动抠出无背景透明底（失败自动降级保留原图）；三视图保留原样
  if (path && (task.kind === "figure" || task.kind === "action" || task.kind === "item")) {
    path = await ensureCutout(path, task, log);
  }
  // 多模态自检：核对图片是否符合描述，不合格自动重生成 1 次（有参考图时一并核对角色/画风一致性）
  // 自检提示词必须与**盘上那张图**同口径：回退绿幕后是绿幕图，拿透明底版提示词去核对必然误判。
  const selfCheckPrompt = taskPrompt;
  if (path && opts.verifyCfg && source === "AI 生成" && !aborted()) {
    try {
      const b64 = await tauri.readFileBase64(path);
      const { ok, reason } = await verifyImage(
        opts.verifyCfg,
        b64,
        `${task.usage}；${selfCheckPrompt}`,
        { references: resolvedReferences },
      );
      if (!ok) {
        log({ step: "图像", message: `自检未通过（自动重生成 1 次）：${task.usage}（${reason}）`, level: "warn", at: Date.now() });
        // 修正后的提示词必须同时改**透明底版**：执行期只认 task.transparentPrompt，
        // 只改 prompt 会让这次"修正重画"仍用原提示词（白烧一次且问题照旧）。
        const fixedPrompt = `${selfCheckPrompt}, IMPORTANT FIX: ${reason}`;
        const fixed = await runImageTask(cfg, {
          ...task,
          prompt: fixedPrompt,
          ...(transparentBg ? { transparentPrompt: fixedPrompt } : {}),
        }, cacheRoot, log, {
          ...opts,
          force: true,
          verifyCfg: undefined,
        });
        if (fixed) {
          // 内层已完成抠图、缓存发布和元数据写入，保留最终图的实际生成参数。
          return fixed;
        } else {
          log({ step: "图像", message: `自检重生成失败，保留原图：${task.usage}`, level: "warn", at: Date.now() });
        }
      }
    } catch (e) {
      if (e instanceof VisionApiError) throw e;
      log({ step: "图像", message: `自检过程出错（保留原图）：${task.usage}（${errMsg(e).slice(0, 120)}）`, level: "warn", at: Date.now() });
    }
  }

  // #1084/#1418 表情差分像素核验（只读、best-effort）：
  // 生图/编辑路径输出是整幅扩散重绘，允许区外必然存在噪声（抠图边缘还会额外制造 alpha 差异），
  // 旧实现用严格逐像素口径核验所有差分 → 系统性误杀 → 删已付费图片 → 重试再失败的死循环。
  // 故这里改用容差核验：仅当明显超出容差（身体/衣物整体漂移）时记 warn 提示，绝不删图、不抛错。
  // 像素冻结的脸部合成路径已在 compositeExpressionFace 内部做严格核验（失败即抛错/回退），不在此重复。
  if (path && isExpressionDiffTask(task) && !aborted()) {
    const basePath = task.refFromTask ? opts.figureBase?.[task.refFromTask] : undefined;
    if (basePath) {
      try {
        const vr = await verifyExpressionFiles(basePath, path, undefined, undefined, "diffusion");
        if (vr && !vr.ok) {
          const note = vr.sizeMismatch
            ? "画布尺寸与底图不一致"
            : `允许区外差异 ${vr.outsideMismatch} 像素、alpha 差异 ${vr.alphaMismatch} 像素`;
          logger.warn("images", "表情差分容差核验差异偏大（已保留原图，仅提示）", { id: task.id, ...vr });
          log({ step: "图像", message: `表情差分核验提示：${task.usage ?? task.id}（${note}，超出容差，疑似身体/衣物漂移；已保留原图，可单张重生成）`, level: "warn", at: Date.now(), taskId: task.id, taskKind: "image" });
        }
      } catch (e) {
        logger.warn("images", "表情差分核验过程出错（保留原图）", { id: task.id, error: errMsg(e).slice(0, 160) });
      }
    }
  }

  if (path) {
    // B69：AI 生成结果写入旁路参数元数据（供下次命中校验）；用户素材拷贝不写，按旧缓存兼容处理。
    if (source.startsWith("AI 生成") && cfg) {
      const meta = imageMetaForTask(task, cfg, taskNegative, transparentBg);
      if (task.refFromTask || task.references?.length || task.kind === "figure" || task.kind === "action") {
        meta.identityFingerprint = identityReferenceFingerprint(resolvedReferences);
      }
      await writeImageArtifactMeta(path, meta);
    }
    // 成品发布后才回收旧格式，避免下次优先命中残留 PNG；失败时既有成品仍可恢复。
    if (source !== "缓存") await retireImageCacheVariants(cacheDir, task.fileName, path);
    const prefix = source === "缓存" ? "[缓存] " : source.startsWith("用户素材") ? `[用户素材] ` : "";
    log({ step: "图像", message: `${prefix}${task.usage}${source.startsWith("用户素材") ? ` <- ${source.replace("用户素材 ", "")}` : ""}`, level: "success", at: Date.now() });
    logger.debug("images", "图像任务完成", { id: task.id, kind: task.kind, usage: task.usage, source, path });
  }
  return path;
}

export async function generateImages(
  cfg: ApiConfig | undefined,
  chapters: ChapterScript[],
  cards: ExtractionResult,
  materials: MaterialAsset[],
  cacheRoot: string,
  log: (ev: PipelineEvent) => void,
  concurrency = 3,
  figureEmotions = true,
  style?: string,
  feedback?: string,
  force = false,
  threeView = true,
  withActions = true,
  verifyCfg?: ApiConfig,
  baseSeed?: number,
  styleAnchor = true,
  isAborted?: () => boolean,
  visualBible?: ProjectVisualBible,
  visionCfg?: ApiConfig,
  safeRewriteCfg?: ApiConfig,
  cgPerChapter = 0,
  maxPerChapter = 0,
  chapterScope?: Set<number>,
  figureDetail: FigureDetail = "full",
  /** 单章强制：这些章节（与 chapterScope 同口径的章节编号）的背景/CG 跳过缓存直接重画（人物/物品不受影响） */
  chapterForce: Set<number> = new Set(),
  /**
   * 同一地点在单章内的背景上限（0=不限，见 BuildImageTaskOptions.backgroundsPerLocation）。
   * 放在参数表**末尾**：本函数在管线与多个测试里是长位置参数调用，插在中间会静默错位。
   */
  backgroundsPerLocation = 0,
  /**
   * 背景复用口径（#1580，见 BuildImageTaskOptions.backgroundReuse）。
   * 同样放在**末尾**：长位置参数调用插在中间会静默错位（上面那条注释的教训）。
   */
  backgroundReuse: BackgroundReuseMode = DEFAULT_BACKGROUND_REUSE,
): Promise<{ images: ImageResultMap; failed: FailedTask[]; generated: number }> {
  const result: ImageResultMap = { bg: {}, cg: {}, figure: {}, item: {} };
  const failed: FailedTask[] = [];
  /** 实际走 API 生成并产出的任务数（缓存命中、跳过、中断、用户素材本地拷贝不计） */
  let generatedCount = 0;
  /** 命中用户素材的待执行任务：走本地拷贝、免费，完成后不计入 generatedCount */
  const materialFree = new Set<ImageTask>();
  // 图片请求限流跟随该 API 自己的并发配置：任务 worker 数与 API 实际并发一致，各 API 互不影响
  if (cfg) setImageConcurrency(cfg, concurrency);
  const approvedBible = visualBible?.status === "approved" ? visualBible : undefined;
  const projectOutputDir = cacheRoot.replace(/[\\/]\.novel2vn[\\/]cache[\\/]?$/, "");
  const imageCacheDir = cacheDirFor(cacheRoot, "images");
  const cachedFigures = (await readAssetMap(projectOutputDir)).figure;
  const cachedReferencesFor = (task: ImageTask): Promise<ImageReference[]> => resolveImageTaskReferences(task, {
    outputDir: projectOutputDir,
    imageCacheDir,
    visualBible: approvedBible,
    figureBase: { ...cachedFigures, ...result.figure },
    styleAnchorPath: !approvedBible && styleAnchor ? `${imageCacheDir}/anchor_style.png` : undefined,
  });
  const visualBibleCacheMarker = `${imageCacheDir}/.visual-bible-fingerprint`;
  const approvedCacheBinding = approvedBible ? cacheBindingForBible(approvedBible) : undefined;
  const storedCacheBinding = approvedBible
    ? await readCacheBinding(visualBibleCacheMarker, approvedBible, approvedCacheBinding!)
    : undefined;
  const globalCacheCurrent = !approvedBible
    || storedCacheBinding?.globalFingerprint === approvedCacheBinding?.globalFingerprint;

  /** 视觉守门已批准的三视图成品路径（文件存在才算）。B78：守门复用不写 images 缓存目录，
   *  裁剪/预分区只查缓存会永远认为缺三视图 → 单章反复建任务、进度与计费计数虚增。 */
  const approvedThreeViewArtifact = async (characterId: string): Promise<string | null> => {
    if (!approvedBible) return null;
    const stored = approvedBible.characters?.[characterId]?.threeViewPath;
    if (!stored) return null;
    const artifactPath = visualBibleArtifactCachePath(projectOutputDir, stored);
    return (await tauri.pathExists(artifactPath).catch(() => false)) ? artifactPath : null;
  };

  // 单章模式精简人物/物品构建：已有三视图/物品图成品、且视觉守门修订未变的角色/物品，
  // 根本不建任务（而非建完再跳过）——400+ 任务的 stat 开销与"顺手生成计费"一并消除。
  // 新角色（无三视图）、新物品、视觉守门修订、force/意见、全量模式不受影响。
  let taskCards = cards;
  // 单章/多选模式：人物图与物品图先收窄到本次范围章节真正用到的角色/物品。
  // 章节灯（chapterScopeImageTasks）按同一口径计数，两边一致才不会出现
  // 「灯显示差图、单章却永远补不上」。
  if (chapterScope) {
    const scopedChapters = chapters.filter((c) => chapterScope.has(c.chapter));
    if (scopedChapters.length) {
      const usedChars = new Set<string>();
      const usedItems = new Set<string>();
      for (const scoped of scopedChapters) {
        for (const id of chapterCharacterIds(scoped)) usedChars.add(id);
        for (const id of chapterItemIds(scoped)) usedItems.add(id);
      }
      const charactersInScope = taskCards.characters.filter((c) => usedChars.has(c.id));
      const itemsInScope = taskCards.items.filter((it) => usedItems.has(it.id));
      if (charactersInScope.length < taskCards.characters.length || itemsInScope.length < taskCards.items.length) {
        const beforeChars = taskCards.characters.length;
        const beforeItems = taskCards.items.length;
        taskCards = { ...taskCards, characters: charactersInScope, items: itemsInScope };
        log({
          step: "图像",
          message: `单章模式：人物/物品图按本次章节的出场范围收窄（角色 ${beforeChars}→${charactersInScope.length}、物品 ${beforeItems}→${itemsInScope.length}）；未出场角色的图画到对应章节时再生成`,
          level: "info",
          at: Date.now(),
        });
      }
    }
  }
  if (chapterScope && !force && !feedback && globalCacheCurrent) {
    // #1521：这个角色的任务**只有一个来源**——就地调 buildImageTasks，文件名与任务 id 都用它产出。
    //
    // 旧实现有一份手写的 `derivativeFileNames`，把表情/服装/动作的命名规则抄了一遍，
    // 并且**漏掉了 maxActionsPerCharacter**：
    //   · buildImageTasks 对动作有 `opts.maxActionsPerCharacter ?? 2` 的上限（images.ts:673），
    //     而主生成路径（下方 buildImageTasks 调用）没有传这个参数 → 实际只生成前 2 个动作；
    //   · 手写清单却按 `for (const a of c.actions ?? [])` 列了**全部**动作。
    // 于是动作超过 2 个的角色永远凑不齐「已有成品」→ 单章模式每次都重建它的三视图与全部差分，
    // 日志承诺的「未重生成、0 计费」对这类角色永远不成立——反复真金白银地重跑。
    // （regenerate.ts 与 generate.ts 的重生成路径传的是 0=全量，与主路径本就不一致，
    //  更说明这份手写清单不可能靠自觉跟上。）
    const builtCharacterTasks = (c: CharacterCard): ImageTask[] => {
      try {
        return buildImageTasks([], { title: "", characters: [c], scenes: [], items: [] }, {
          figureEmotions,
          detail: figureDetail,
          threeView,
          actions: withActions,
          baseSeed,
          styleAnchor: approvedBible ? false : styleAnchor,
        });
      } catch {
        /* 单角色任务构建失败时退回旧行为（无 meta 视为命中），主流程构建会再抛 */
        return [];
      }
    };
    const keepChars: CharacterCard[] = [];
    let skippedChars = 0;
    // B69：裁剪判定同时校验旁路参数 meta——模型/种子/负面词变化后旧缓存不算「已有成品」，
    // 否则单章模式会因"文件在"直接跳过构建，参数不匹配的旧图永远不重生成。
    for (const c of taskCards.characters) {
      const revised = !!approvedCacheBinding
        && storedCacheBinding?.characterRevisions[c.id] !== approvedCacheBinding.characterRevisions[c.id];
      let hasThree: string | null = null;
      try {
        hasThree = await cacheHit(imageCacheDir, `threeview_${sanitizeId(c.id)}.png`);
      } catch {
        hasThree = null;
      }
      // B78：缓存目录没有时再看视觉守门三视图（获批三视图的复用产物）
      if (!hasThree) hasThree = await approvedThreeViewArtifact(c.id);
      if (!hasThree || revised) {
        keepChars.push(c);
        continue;
      }
      // 只有三视图还不够：开启表情差分 / 切到完整档 / 新增服装动作后，
      // 缺的差分若因为"三视图存在"被一起裁掉，单章和队列都永远补不上。
      let complete = true;
      for (const task of builtCharacterTasks(c)) {
        const hit = await cacheHit(imageCacheDir, task.fileName).catch(() => null);
        const expected = cfg ? expectedImageMetaForTask(task, cfg, DEFAULT_NEGATIVE) : undefined;
        if (!hit || (expected && !(await cachedImageMetaMatches(hit, expected, () => cachedReferencesFor(task))))) {
          complete = false;
          break;
        }
      }
      if (complete) skippedChars++;
      else keepChars.push(c);
    }
    const keepItems: ItemCard[] = [];
    let skippedItems = 0;
    for (const it of taskCards.items) {
      let hasItem: string | null = null;
      try {
        hasItem = await cacheHit(imageCacheDir, `item_${sanitizeId(it.id)}.png`);
      } catch {
        hasItem = null;
      }
      const itemTask = cfg
        ? buildImageTasks([], { title: "", characters: [], scenes: [], items: [it] }, { styleAnchor: false })[0]
        : undefined;
        const expectedMeta = itemTask?.fileName ? expectedImageMetaForTask(itemTask, cfg, DEFAULT_NEGATIVE) : null;
      if (!hasItem || (expectedMeta && !(await cachedImageMetaMatches(hasItem, expectedMeta, () => cachedReferencesFor(itemTask!))))) keepItems.push(it);
      else skippedItems++;
    }
    if (skippedChars > 0 || skippedItems > 0) {
      taskCards = { ...taskCards, characters: keepChars, items: keepItems };
      log({
        step: "图像",
        message: `单章模式：${skippedChars} 个角色（三视图与全部差分/服装/动作均已有成品）、${skippedItems} 个物品图已有成品，本次不构建任务（未重生成、0 计费）`,
        level: "info",
        at: Date.now(),
      });
    }
  }

  const tasks = buildImageTasks(chapters, taskCards, {
    cgPerChapter,
    maxPerChapter,
    figureEmotions,
    detail: figureDetail,
    style: approvedBible?.styleDescription ?? style,
    feedback,
    threeView,
    actions: withActions,
    baseSeed,
    styleAnchor: approvedBible ? false : styleAnchor,
    chapterIndexes: chapterScope,
    backgroundsPerLocation,
    backgroundReuse,
  });

  await tauri.mkdirAll(cacheDirFor(cacheRoot, "images"));
  const imageForceFor = (task: ImageTask): boolean => {
    if (force || !globalCacheCurrent) return true;
    // 单章强制：只重画点名章节的背景/CG（人物/物品是项目级的，不动）
    if (chapterForce.size > 0 && (task.kind === "background" || task.kind === "cg")
      && task.chapter !== undefined && chapterForce.has(task.chapter)) return true;
    // #1580：背景复用后一张图服务多个章节，被点名的章节可能不是代表所在章——
    // 只按 task.chapter 判定会让「重画这一章」对跨章共享的背景完全失效。
    if (chapterForce.size > 0 && task.kind === "background"
      && (task.bgChapters ?? []).some((c) => chapterForce.has(c))) return true;
    if (!task.characterId || !approvedCacheBinding) return false;
    return storedCacheBinding?.characterRevisions[task.characterId]
      !== approvedCacheBinding.characterRevisions[task.characterId];
  };
  // 档位预算的可见性：次要角色/路人被压掉多少张，必须在日志里说清楚——
  // 用户看到的是「图少了」，得能一眼对上是哪些角色、为什么，而不是怀疑漏生成。
  const budgetReport = figureBudgetReport(taskCards.characters, {
    figureEmotions,
    detail: figureDetail,
    threeView,
    actions: withActions,
  });
  if (budgetReport.saved > 0) {
    log({
      step: "图像",
      message: `角色图片档位：主要角色 ${budgetReport.byTier.main} 人（全量）、次要角色 ${budgetReport.byTier.supporting} 人（表情≤5/服装≤1/动作≤1）、路人 ${budgetReport.byTier.cameo} 人（默认立绘+1 表情，无服装/动作）——共少生成 ${budgetReport.saved} 张差分；如需某角色全量，请在卡片编辑里把它的「图片档位」改回主要角色`,
      level: "info",
      at: Date.now(),
    });
  }
  // 「按剧本实际使用出图」的可见性：用户看到图变少，要能一眼对上是哪些差分被省掉了
  const usageReport = imageUsageReport(taskCards.characters);
  if (usageReport.characters > 0) {
    const savedUsage =
      Math.max(0, usageReport.emotions[0] - usageReport.emotions[1])
      + Math.max(0, usageReport.costumes[0] - usageReport.costumes[1])
      + Math.max(0, usageReport.actions[0] - usageReport.actions[1]);
    log({
      step: "图像",
      message: `按剧本实际使用出图（${usageReport.characters} 个角色有使用记录）：表情 ${usageReport.emotions[0]}→${usageReport.emotions[1]}、服装 ${usageReport.costumes[0]}→${usageReport.costumes[1]}、动作 ${usageReport.actions[0]}→${usageReport.actions[1]}（动作改为按剧本用量挑选，剧本里用到的动作不再缺图）${savedUsage > 0 ? `——共少生成 ${savedUsage} 张永远用不上的差分` : ""}`,
      level: "info",
      at: Date.now(),
    });
  }
  logger.info("images", "开始生成图像素材", {
    totalTasks: tasks.length,
    anchor: tasks.filter((t) => t.kind === "anchor").length,
    threeview: tasks.filter((t) => t.kind === "threeview").length,
    action: tasks.filter((t) => t.kind === "action").length,
    bg: tasks.filter((t) => t.kind === "background").length,
    cg: tasks.filter((t) => t.kind === "cg").length,
    figure: tasks.filter((t) => t.kind === "figure").length,
    item: tasks.filter((t) => t.kind === "item").length,
    tierMain: budgetReport.byTier.main,
    tierSupporting: budgetReport.byTier.supporting,
    tierCameo: budgetReport.byTier.cameo,
    tierSavedFigures: budgetReport.saved,
    usageCharacters: usageReport.characters,
    usageEmotions: usageReport.emotions,
    usageCostumes: usageReport.costumes,
    usageActions: usageReport.actions,
    backgroundsPerLocation,
    cfg: !!cfg,
    figureEmotions,
    threeView,
    force,
    baseSeed,
    styleAnchor,
    hasFeedback: !!feedback,
    style: style ? style.slice(0, 80) : "(默认)",
    concurrency,
  });

  // 实时进度与分 pass 定义见下方静默预分区之后（进度只统计实际执行的任务）

  // 任务 key 覆盖计数：同一 id 多次产出（scene.id 重复等）会互相覆盖 → 记录差异让用户可察觉
  let overwriteCount = 0;
  // B68：assets.json 落盘改为内存缓冲 + 节流合并写。
  // 旧实现每张图成功都调用 updateAssetMap（全量读 + 全量写），400 张图 = 400 次递增全量重写（O(n²)）。
  // 现在：每 12 张或 2s（先到者）合并写一次，函数结束前强制 flush；失败只告警不阻断出图。
  // 取舍：单张完成瞬间前端读到的 assets.json 可能滞后到上一批（最迟约 2s）；前端生成期本就有
  // 2s 轮询 assets.json（stores/generate.ts startAssetLiveRefresh），素材页以轮询为准不会漏图。
  const ASSET_FLUSH_MAX_PENDING = 12;
  const ASSET_FLUSH_INTERVAL_MS = 2000;
  let assetsPending = 0;
  let assetFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let assetFlushChain: Promise<void> = Promise.resolve();
  let assetFlushWarned = false;
  const flushAssetsNow = (): Promise<void> => {
    if (assetsPending === 0) return assetFlushChain;
    assetsPending = 0;
    if (assetFlushTimer !== null) {
      clearTimeout(assetFlushTimer);
      assetFlushTimer = null;
    }
    const merge = updateAssetMap(projectOutputDir, (assets) => {
      Object.assign(assets.bg, result.bg);
      Object.assign(assets.cg, result.cg);
      Object.assign(assets.figure, result.figure);
      Object.assign(assets.item, result.item);
    }).catch((e) => {
      // 写失败不能阻断整批生成：文件已落盘，结束后会再 flush 一次；仅首次告警避免刷屏
      if (!assetFlushWarned) {
        assetFlushWarned = true;
        logger.warn("images", "assets.json 增量写入失败（素材页可能滞后，流程结束时会再写一次）", { error: errMsg(e) });
      }
    });
    assetFlushChain = assetFlushChain.then(() => merge, () => merge);
    return assetFlushChain;
  };
  const scheduleAssetFlush = (): void => {
    if (assetsPending >= ASSET_FLUSH_MAX_PENDING) {
      void flushAssetsNow();
      return;
    }
    if (assetFlushTimer !== null) return;
    assetFlushTimer = setTimeout(() => {
      assetFlushTimer = null;
      void flushAssetsNow();
    }, ASSET_FLUSH_INTERVAL_MS);
  };

  const record = (task: ImageTask, path: string) => {
    const map =
      task.kind === "background" ? result.bg
      : task.kind === "cg" ? result.cg
      : task.kind === "figure" || task.kind === "threeview" || task.kind === "action" ? result.figure
      : task.kind === "item" ? result.item
      : null;
    if (map && map[task.id] !== undefined && map[task.id] !== path) overwriteCount++;
    switch (task.kind) {
      case "background": {
        result.bg[task.id] = path;
        // #1580：同桶场景共用本任务的文件——渲染端逐场景查 assets.bg[scene.id]，
        // 别名不写进去就会退回"沿用上一张背景"（同一个房间白天/夜里串图）。
        // 别名与代表指向同一路径，不额外计费、不额外占盘。
        for (const sid of task.bgSceneIds ?? []) {
          if (sid === task.id || result.bg[sid] === path) continue;
          if (result.bg[sid] !== undefined) overwriteCount++;
          result.bg[sid] = path;
        }
        break;
      }
      case "cg": result.cg[task.id] = path; break;
      case "figure": result.figure[task.id] = path; break;
      case "threeview": result.figure[task.id] = path; break;
      case "action": result.figure[task.id] = path; break;
      case "item": result.item[task.id] = path; break;
      case "anchor": break;
    }
    if (map) {
      assetsPending++;
      scheduleAssetFlush();
    }
  };

  // 静默预分区：纯文件缓存命中的任务直接记入结果，不走执行/进度/写盘链路。
  // 解决"点一次图像重生成，全书 N 张图挨个走一遍进度"——命中只是本地文件存在性＋尺寸检查＋meta 参数校验，
  // 不产生 API 调用。force/用户素材/尺寸或参数不符等情况仍进 pending，由 runImageTask 原逻辑处理。
  // （imageCacheDir 见函数开头，单章精简已复用）
  const pending: ImageTask[] = [];
  let cacheReused = 0;
  for (const task of tasks) {
    if (imageForceFor(task)) {
      pending.push(task);
      continue;
    }
    // B78：视觉守门已批准三视图的复用（runImageTask 直接引用守门产物、不写 images 缓存）直接记入结果，
    // 不进 pending → 不发进度、不计 generatedCount，修复三视图"假生成"导致的计数虚增。
    const bibleThreeView = task.kind === "threeview" && task.characterId
      ? await approvedThreeViewArtifact(task.characterId)
      : null;
    if (bibleThreeView) {
      record(task, bibleThreeView);
      cacheReused++;
      continue;
    }
    let hit: string | null = null;
    try {
      const c = await cacheHit(imageCacheDir, task.fileName);
      // B69：旁路参数 meta 不一致的旧缓存视为未命中（重生成）；无 meta 的存量缓存仍命中。
      const metaOk = !!c && (!cfg || await cachedImageMetaMatches(c, expectedImageMetaForTask(task, cfg, DEFAULT_NEGATIVE), () => cachedReferencesFor(task)));
      if (c && metaOk) {
        if (task.width > 0 && task.height > 0) {
          // #1498：三态判定必须显式收窄——字符串结果恒为真值，旧的 `(await …) ? c : null`
          // 会永远命中缓存，尺寸校验形同虚设（"mismatch" 也算通过）。
          const sizeState = await tauri.imageSizeMatches(c, task.width, task.height).catch((): "unknown" => "unknown");
          hit = sizeState === "mismatch" ? null : c;
        } else {
          hit = c;
        }
      }
    } catch {
      hit = null;
    }
    if (hit) {
      record(task, hit);
      cacheReused++;
    } else {
      // 用户素材本地拷贝免费：与 runImageTask 同判定（item＋已批准视觉守门＋有 API 时作参考图仍计费，其余拷贝免费）
      const billableRef = !!cfg && task.kind === "item" && !!approvedBible;
      if (!billableRef && findMaterial(materials, task)) materialFree.add(task);
      pending.push(task);
    }
  }

  // 旧版 CG 文件迁移（一次性）：旧命名 cg_<章节号>_<scene>.png → 新命名 cg_<scene>.png。
  // scene.id 跨章唯一，可直接改名复用，避免改键后旧 CG 全被误判缺失而重生成。
  if (pending.some((t) => t.kind === "cg")) {
    try {
      const entries = await tauri.listDir(imageCacheDir);
      const legacy = entries.filter((e) => !e.isDir && /^cg_\d+_.+\.(png|jpg|jpeg|webp)$/i.test(e.name));
      if (legacy.length) {
        const pendingCg = new Map(pending.filter((t) => t.kind === "cg").map((t) => [t.fileName.replace(/\.(png|jpg|jpeg|webp)$/i, ""), t]));
        for (const e of legacy) {
          const base = e.name.replace(/\.(png|jpg|jpeg|webp)$/i, "");
          const scenePart = base.replace(/^cg_\d+_/, "cg_");
          const task = pendingCg.get(scenePart);
          if (task) {
            const target = `${imageCacheDir}/${task.fileName}`;
            try {
              await tauri.copyFile(e.path, target);
              record(task, target);
              cacheReused++;
              pending.splice(pending.indexOf(task), 1);
              log({ step: "图像", message: `旧版 CG 已迁移复用（免重生成）：${task.usage}`, level: "info", at: Date.now() });
            } catch {
              /* 迁移失败则正常生成 */
            }
          }
        }
      }
    } catch {
      /* 目录不存在等，忽略 */
    }
  }

  // 实时进度：total 只统计实际执行的任务（每个恰好发一次进度）；纯缓存命中不发进度事件、不写盘、不刷素材页
  const total = pending.length;
  let done = 0;
  const emitProgress = (task: ImageTask, extra = ""): void => {
    done++;
    const label = (task.usage ?? task.fileName) + extra;
    log({
      step: "图像",
      message: `进度 ${done}/${total}：${label}`,
      level: "info",
      at: Date.now(),
      progress: { done, total, label },
    });
  };

  // 五阶段执行（链式图生图保证形象/画风一致），仅对未命中任务：
  // 风格锚点 → 三视图 → 默认立绘+背景/CG/物品（背景/CG 以锚点为参考）→ 表情差分（以默认立绘为参考）→ 动作（以三视图为参考）
  const leadingPass = pending.filter((t) => t.kind === "threeview");
  // 默认立绘的 emotion 为 "normal"，必须归入首轮，否则表情差分没有参考图（曾导致角色形象漂移）
  const firstPass = pending.filter(
    (t) => (t.kind === "figure" && (!t.emotion || t.emotion === "normal")) || t.kind === "background" || t.kind === "cg" || t.kind === "item",
  );
  const emotionPass = pending.filter((t) => t.kind === "figure" && t.emotion && t.emotion !== "normal");
  const actionPass = pending.filter((t) => t.kind === "action");

  if (pending.length === 0) {
    const figureTotal = tasks.filter((t) => t.kind === "figure" || t.kind === "threeview" || t.kind === "action").length;
    log({
      step: "图像",
      message: `图像阶段完成：${cacheReused} 项全部命中缓存，无需生成（0 计费${figureTotal > 0 ? `；人物基础图 ${figureTotal} 张全部复用，未重生成` : ""}）`,
      level: "success",
      at: Date.now(),
    });
  } else if (cacheReused > 0) {
    const parts: string[] = [];
    const nBg = pending.filter((t) => t.kind === "background").length;
    const nCg = pending.filter((t) => t.kind === "cg").length;
    const nFig = pending.filter((t) => t.kind === "figure" || t.kind === "threeview" || t.kind === "action").length;
    const nItem = pending.filter((t) => t.kind === "item").length;
    const nAnchor = pending.filter((t) => t.kind === "anchor").length;
    if (nBg) parts.push(`背景 ${nBg}`);
    if (nCg) parts.push(`CG ${nCg}`);
    if (nFig) parts.push(`人物图 ${nFig}`);
    if (nItem) parts.push(`物品图 ${nItem}`);
    if (nAnchor) parts.push(`风格锚点 ${nAnchor}`);
    log({
      step: "图像",
      message: `缓存复用 ${cacheReused} 项${nFig === 0 ? "（人物基础图全部复用，未重生成）" : ""}，实际生成 ${pending.length} 项（${parts.join("、")}）…`,
      level: "info",
      at: Date.now(),
    });
  }

  /** B74：视觉通道级致命错误（配置错误/模型不支持看图/响应非法）。
   *  此类错误对每个任务都会重复发生，继续执行只会持续付费；记录为共享状态后，
   *  所有 worker 在循环入口/下一轮停止派发（已在途的请求无法取消，允许跑完），
   *  函数末尾仍向调用方抛出，保持原错误契约。 */
  let fatalError: VisionApiError | null = null;

  const runPass = async (pass: ImageTask[], anchorPath?: string) => {
    let idx = 0;
    const worker = async () => {
      while (idx < pass.length) {
        if (fatalError || isAborted?.()) return;
        const task = pass[idx++];
        try {
          const p = await runImageTask(cfg, task, cacheRoot, log, {
            materials,
            force: imageForceFor(task),
            isAborted,
            figureBase: result.figure,
            visualBible: approvedBible,
            outputDir: projectOutputDir,
            verifyCfg,
            visionCfg,
            safeRewriteCfg,
            styleAnchorPath: anchorPath,
            negativePrompt: DEFAULT_NEGATIVE,
          });
          if (p) {
            record(task, p);
            if (!materialFree.has(task)) generatedCount++;
            // B68：只登记缓冲并按节流合并落盘（每 12 张 / 2s），不再逐张全量重写 assets.json；
            // 前端素材页由 2s 轮询 assets.json 兜底刷新，逐步接近旧「先落盘再发进度」的可见性。
          } else if (isAborted?.()) {
            // 已中止且本任务未产出：不计进度、不上屏（避免停止后进度条继续涨）
            return;
          }
          emitProgress(task);
        } catch (e) {
          if (e instanceof VisionApiError) {
            // B74：不在这里直接 throw——throw 会让 Promise.all 立即拒绝而其余 worker 继续跑完
            // 各自剩余的任务（每个都付费）；改为登记共享致命错误，循环入口统一退出。
            fatalError ??= e;
            return;
          }
          emitProgress(task, "（失败）");
          // 单任务失败不阻断整章：记录并继续
          failed.push({
            id: task.id,
            kind: "image",
            step: "图像",
            message: `${task.usage}：${errMsg(e).slice(0, 140)}`,
            at: Date.now(),
          });
          log({
            step: "图像",
            message: `失败（已跳过，可在「失败项」重试）：${task.usage}（${errMsg(e).slice(0, 100)}）`,
            level: "error",
            at: Date.now(),
            taskId: task.id,
            taskKind: "image",
          });
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  };

  // 风格锚点先生成，供背景/CG 引用
  let anchorPath: string | undefined;
  const anchorTask = pending.find((t) => t.kind === "anchor");
  if (anchorTask) {
    // B74：锚点走独立调用，视觉致命错误同样登记为共享状态（先收尾 flush，末尾统一抛出）
    try {
      const p = await runImageTask(cfg, anchorTask, cacheRoot, log, {
        materials,
        force: imageForceFor(anchorTask),
        isAborted,
        figureBase: result.figure,
        visualBible: approvedBible,
        outputDir: projectOutputDir,
        verifyCfg,
        negativePrompt: DEFAULT_NEGATIVE,
      });
      emitProgress(anchorTask);
      if (p) {
        anchorPath = p;
        generatedCount++;
      }
    } catch (e) {
      if (e instanceof VisionApiError) fatalError ??= e;
      else throw e;
    }
  } else {
    // 锚点命中缓存：静默解析路径供背景/CG 引用，不执行、不发进度
    const anchorDef = tasks.find((t) => t.kind === "anchor");
    if (anchorDef) {
      try {
        anchorPath = (await cacheHit(imageCacheDir, anchorDef.fileName)) ?? undefined;
      } catch {
        anchorPath = undefined;
      }
    }
  }
  if (isAborted?.()) {
    log({ step: "图像", message: "已中止（后续图片任务不再继续，已生成的保留）", level: "warn", at: Date.now() });
  } else if (!fatalError) {
    // B74：一旦出现视觉致命错误，后续 pass 不再启动（避免成批重复付费请求）
    await runPass(leadingPass, anchorPath);
    if (!fatalError) await runPass(firstPass, anchorPath);
    if (!fatalError) await runPass(emotionPass, anchorPath);
    if (!fatalError) await runPass(actionPass, anchorPath);
  }
  if (fatalError) {
    log({
      step: "图像",
      message: `视觉通道致命错误，已停止派发剩余图片任务（已生成的保留）：${errMsg(fatalError).slice(0, 160)}`,
      level: "error",
      at: Date.now(),
    });
  }

  // B68：函数结束前强制 flush（含中止/部分失败的分支）：已生成的图映射必须全部落盘，
  // 后续「组装」阶段与下次运行都依赖 assets.json 完整。
  if (assetFlushTimer !== null) {
    clearTimeout(assetFlushTimer);
    assetFlushTimer = null;
  }
  await flushAssetsNow();

  for (const chapter of chapters) {
    for (const scene of chapter.scenes) {
      scene.chapterOf = chapter.chapter;
      const bg = result.bg[scene.id];
      if (bg) scene.bgFile = bg;
      const cg = result.cg[scene.id];
      if (cg) scene.cgFile = cg;
    }
  }

  // 任务数 vs 实际产物数差异：scene.id 重复等会导致任务产出互相覆盖（92 个背景任务挤进 6 张），
  // 此处显式告警，避免「生成了但图不够」被静默吞掉。
  const produced = Object.keys(result.bg).length + Object.keys(result.cg).length + Object.keys(result.figure).length + Object.keys(result.item).length;
  const recordableTasks = tasks.filter((t) => t.kind !== "anchor").length;
  const missing = recordableTasks - produced - failed.length;
  if (missing > 0 || overwriteCount > 0) {
    log({
      step: "图像",
      message: `图像阶段完成：任务 ${recordableTasks} 个，产出 ${produced} 张，失败 ${failed.length} 个${missing > 0 ? `，${missing} 个任务产出缺失（多因场景 id 重复互相覆盖）` : ""}${overwriteCount > 0 ? `，${overwriteCount} 个任务 key 被覆盖` : ""}`,
      level: "warn",
      at: Date.now(),
    });
  }
  logger.info("images", "图像素材生成完成", {
    bg: Object.keys(result.bg).length,
    cg: Object.keys(result.cg).length,
    figure: Object.keys(result.figure).length,
    item: Object.keys(result.item).length,
    failed: failed.length,
    overwriteCount,
    recordableTasks,
    produced,
  });

  // 无条件写缓存绑定标记（即使本次有部分任务失败，甚至用户中止）：
  // 成功生成的图已落盘 → 下次 cacheHit 命中；缺失/失败的重新生成（补缺），不会全量重跑。
  // 修复：旧逻辑要求 failed.length===0 且未中止才写，导致任一失败或中止后整批图永远无法缓存复用，
  // 每次重跑项目都全量重新生成（用户报告「中断后必须全部重新生成」）。
  if (approvedBible && cfg) {
    await tauri.writeTextFile(visualBibleCacheMarker, JSON.stringify(approvedCacheBinding));
  }

  // B74：视觉致命错误在收尾（flush / 缓存绑定标记）完成后统一抛出，保持「仍向调用方抛出」的契约
  if (fatalError) throw fatalError;

  return { images: result, failed, generated: generatedCount };
}

function cacheBindingForBible(bible: ProjectVisualBible): VisualBibleCacheBinding {
  const characterRevisions = Object.fromEntries(
    Object.entries(bible.characters).map(([characterId, character]) => [characterId, character.revision]),
  );
  const existingBinding = bible.cacheBinding;
  if (existingBinding
    && Object.keys(characterRevisions).every((characterId) => Number.isInteger(existingBinding.characterRevisions[characterId]))) {
    return existingBinding;
  }
  return {
    globalFingerprint: existingBinding?.globalFingerprint ?? bible.inputFingerprint,
    characterRevisions,
  };
}

async function readCacheBinding(
  markerPath: string,
  bible: ProjectVisualBible,
  currentBinding: VisualBibleCacheBinding,
): Promise<VisualBibleCacheBinding | undefined> {
  try {
    const marker = (await tauri.readTextFile(markerPath)).text.trim();
    if (marker === bible.inputFingerprint || marker === currentBinding.globalFingerprint) {
      return {
        globalFingerprint: currentBinding.globalFingerprint,
        characterRevisions: { ...currentBinding.characterRevisions },
      };
    }
    const parsed = JSON.parse(marker) as Partial<VisualBibleCacheBinding>;
    if (typeof parsed.globalFingerprint !== "string"
      || !parsed.characterRevisions
      || typeof parsed.characterRevisions !== "object") return undefined;
    return {
      globalFingerprint: parsed.globalFingerprint,
      characterRevisions: Object.fromEntries(
        Object.entries(parsed.characterRevisions).filter(([, revision]) => Number.isInteger(revision) && revision >= 0),
      ) as Record<string, number>,
    };
  } catch {
    return undefined;
  }
}

function findMaterial(materials: MaterialAsset[], task: ImageTask): MaterialAsset | undefined {
  // 表情差分任务不匹配用户素材（用 normal 立绘做参考图保证一致性）
  if (task.kind === "figure" && task.emotion && task.emotion !== "normal") return undefined;
  // 优先精确映射（用户手动指定该素材用于哪个角色/物品）
  const mapped = materials.find((m) => m.extra?.mapTo === task.id);
  if (mapped) return mapped;

  let keywords: string[] = [];
  const usage = task.usage ?? "";
  switch (task.kind) {
    case "figure": keywords = [task.id, usage.replace(/^立绘-/, "")]; break;
    case "item": keywords = [task.id, usage.replace(/^物品-/, "")]; break;
    case "background": keywords = [task.id, usage.replace(/^背景-/, "")]; break;
    default: return undefined;
  }
  const kind = task.kind === "figure" ? "character" : task.kind === "item" ? "item" : "background";
  return materials.find((m) => m.kind === kind && nameContains(m.name, keywords));
}

/** 对单张素材重新抠图：读取图片 → 抠出透明底 → 更新 assets.json 映射。
 * 用于素材页「抠图」按钮，出问题时单独重抠而无需重新生成整张图。
 * 返回抠图后的新文件路径；若已透明/无需抠图则返回原路径。
 * 注意：背景/CG 属于场景图，不抠图（仅立绘/物品可抠透明底）。
 */
export async function reCutoutAsset(
  outputDir: string,
  assetMapKey: "figure" | "item",
  assetKey: string,
  filePath: string,
  log: (ev: PipelineEvent) => void,
): Promise<string | null> {
  const task: ImageTask = {
    kind: assetMapKey === "item" ? "item" : "figure",
    id: assetKey,
    fileName: filePath.split(/[\\/]/).pop() || "asset.png",
    prompt: "",
    width: 0,
    height: 0,
  };
  try {
    const newPath = await ensureCutout(filePath, task, log);
    await updateAssetMap(outputDir, (assets) => { assets[assetMapKey][assetKey] = newPath; });
    return newPath;
  } catch (e) {
    const msg = errMsg(e);
    const hint = cutoutErrorHint(msg);
    log({ step: "图像", message: `重新抠图失败：${assetKey}（${msg.slice(0, 220)}${hint ? " " + hint : ""}）`, level: "error", at: Date.now() });
    return null;
  }
}

interface RepairImageReport {
  /** 剪掉的过期映射条目（当前剧本/卡片不再引用） */
  prunedRefs: number;
  /** 迁移的旧版 CG（映射键＋文件改名复用） */
  migratedCg: number;
  /** 删除的孤儿图片文件 */
  purgedFiles: number;
  /** 剪掉的"映射有、文件无"条目（下次运行自动补生成） */
  missingDropped: number;
  /** 是否因中断提前结束（映射变更可能只完成了一部分） */
  aborted: boolean;
}

const MANAGED_IMAGE_PREFIXES = ["bg_", "cg_", "figure_", "item_", "threeview_", "anchor_"];

/** 图片产物结构修复（一键清理无效素材）：
 * - 映射剪枝：只剪「调用方给出完整剧本/卡片」且能明确判定过期的条目；
 *   bg/cg 以剧本场景为准，人物/物品以 buildImageTasks 重建的当前任务 id 为准；
 *   未提供剧本/卡片的分区不剪（避免单章等不完整上下文误删）。
 * - 旧版 CG 迁移：映射键 cg_<章>_<scene> → <scene>，文件同步改名。
 * - 孤儿文件：images 目录下有管理前缀、但不被任何映射引用的文件删除。
 * - 缺文件条目：映射指向的文件已不存在 → 删条目（下次运行自动补生成）。
 * 图片/背景等其它产物不受影响。返回统计。 */
export async function repairImageAssets(
  outputDir: string,
  opts: {
    chapters?: ChapterScript[];
    cards?: ExtractionResult;
    figureEmotions?: boolean;
    figureDetail?: FigureDetail;
    threeView?: boolean;
    withActions?: boolean;
    cgPerChapter?: number;
    maxPerChapter?: number;
    /** 与主管线同口径的「同一地点每章背景上限」：口径不一致会把还在用的背景当垃圾剪掉 */
    backgroundsPerLocation?: number;
    /** 与主管线同口径的背景复用（#1580）：复用开启时保留集是**全部场景**，否则会把别名映射当过期剪掉 */
    backgroundReuse?: BackgroundReuseMode;
  },
  log: (ev: PipelineEvent) => void,
  isAborted?: () => boolean,
): Promise<RepairImageReport> {
  const report: RepairImageReport = { prunedRefs: 0, migratedCg: 0, purgedFiles: 0, missingDropped: 0, aborted: false };
  const cacheRoot = `${outputDir.replace(/[\\/]+$/, "")}/.novel2vn/cache`;
  const imageCacheDir = cacheDirFor(cacheRoot, "images");
  await tauri.mkdirAll(imageCacheDir);
  const map = await readAssetMap(outputDir);
  if (isAborted?.()) {
    report.aborted = true;
    log({ step: "图像", message: "清理无效素材已中断（未执行任何操作）", level: "warn", at: Date.now() });
    return report;
  }

  // 期望 key 集合（仅当调用方给出完整上下文时才用于剪枝）
  let bgKeep: Set<string> | null = null;
  let cgKeep: Set<string> | null = null;
  let figureKeep: Set<string> | null = null;
  let itemKeep: Set<string> | null = null;
  if (opts.chapters) {
    bgKeep = new Set();
    cgKeep = new Set();
    for (const ch of opts.chapters) {
      // 背景保留集必须与主管线同口径（含「同一地点每章上限」/背景复用）：口径不一致会把还在用的背景
      // 当过期条目剪掉、再当孤儿文件删掉，而下次生成又要重新付费画回来。
      for (const s of selectBackgroundScenes(ch, opts.backgroundsPerLocation ?? 0, opts.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE).scenes) bgKeep.add(s.id);
      for (const s of ch.scenes) if (s.cgEvent) cgKeep.add(s.id);
    }
  }
  if (opts.cards) {
    const tasks = buildImageTasks(opts.chapters ?? [], opts.cards, {
      cgPerChapter: opts.cgPerChapter ?? 0,
      maxPerChapter: opts.maxPerChapter ?? 0,
      figureEmotions: opts.figureEmotions,
      detail: opts.figureDetail ?? "full",
      threeView: opts.threeView,
      actions: opts.withActions,
      // 0 = 不额外限制：有剧本使用记录时按用量降序取到档位预算，没有记录时覆盖卡面全部动作。
      // 缺了会把第 3 个起的动作当过期剪映射、再当孤儿删文件（与主管线同口径）。
      maxActionsPerCharacter: 0,
      backgroundsPerLocation: opts.backgroundsPerLocation ?? 0,
      backgroundReuse: opts.backgroundReuse ?? DEFAULT_BACKGROUND_REUSE,
    });
    figureKeep = new Set(tasks.filter((t) => t.kind === "figure" || t.kind === "threeview" || t.kind === "action").map((t) => t.id));
    itemKeep = new Set(tasks.filter((t) => t.kind === "item").map((t) => t.id));
  }

  const dropMissing = async (section: Record<string, string>): Promise<void> => {
    // 跨扩展名兼容：映射存 .png 而盘存 .jpg（API 常回 jpeg）不算缺失；
    // 找到变体时把映射修正到实际文件，避免误删映射。
    for (const [k, p] of Object.entries(section)) {
      if (isAborted?.()) return;
      try {
        if (await tauri.pathExists(p)) continue;
      } catch {
        /* 查询失败继续走变体检查 */
      }
      const base = p.replace(/\.(png|jpg|jpeg|webp)$/i, "");
      let fixed: string | null = null;
      for (const ext of IMAGE_EXTS) {
        const candidate = `${base}.${ext}`;
        if (candidate === p) continue;
        try {
          if (await tauri.pathExists(candidate)) {
            fixed = candidate;
            break;
          }
        } catch {
          /* ignore */
        }
      }
      if (fixed) {
        section[k] = fixed;
        continue;
      }
      delete section[k];
      report.missingDropped++;
    }
  };

  // 旧版 CG 映射键迁移：cg_<章>_<scene> → <scene>（场景仍存在才迁，否则按过期剪掉）。
  // 新键本身在保留集里时先认，避免数字开头的 scene.id（如 1_a）被当旧版误伤。
  for (const [k, p] of Object.entries(map.cg)) {
    if (cgKeep?.has(k)) continue;
    const m = /^(\d+)_(.+)$/.exec(k);
    if (!m) continue;
    const sceneId = m[2];
    if (cgKeep && !cgKeep.has(sceneId)) {
      delete map.cg[k];
      report.prunedRefs++;
      continue;
    }
    if (map.cg[sceneId] === undefined) {
      map.cg[sceneId] = p;
      report.migratedCg++;
    }
    delete map.cg[k];
  }

  if (bgKeep) for (const k of Object.keys(map.bg)) if (!bgKeep.has(k)) { delete map.bg[k]; report.prunedRefs++; }
  if (cgKeep) for (const k of Object.keys(map.cg)) if (!cgKeep.has(k) && !/^\d+_/.test(k)) { delete map.cg[k]; report.prunedRefs++; }
  if (figureKeep) for (const k of Object.keys(map.figure)) if (!figureKeep.has(k)) { delete map.figure[k]; report.prunedRefs++; }
  if (itemKeep) for (const k of Object.keys(map.item)) if (!itemKeep.has(k)) { delete map.item[k]; report.prunedRefs++; }

  await dropMissing(map.bg);
  await dropMissing(map.cg);
  await dropMissing(map.figure);
  await dropMissing(map.item);

  // 旧版 CG 文件改名：cg_<章>_<scene>.* → cg_<scene>.*（目标已存在则直接删旧文件）
  try {
    const entries = await tauri.listDir(imageCacheDir);
    for (const e of entries) {
      if (isAborted?.()) break;
      if (e.isDir) continue;
      const m = /^cg_\d+_(.+\.(png|jpg|jpeg|webp))$/i.exec(e.name);
      if (!m) continue;
      const target = `${imageCacheDir}/cg_${m[1]}`;
      try {
        if (await tauri.pathExists(target)) {
          await tauri.removePath(e.path).catch(() => {});
        } else {
          await tauri.copyFile(e.path, target);
          await tauri.removePath(e.path).catch(() => {});
        }
        report.migratedCg++;
      } catch {
        /* 迁移失败保留原文件 */
      }
    }
  } catch {
    /* 目录不存在等 */
  }

  // 孤儿文件：有管理前缀、但不被映射引用的删除。
  // 注意锚点 anchor_style.png 不在映射里（设计如此），必须排除，否则每次清理必误删画风基准。
  const referenced = new Set<string>();
  for (const section of [map.bg, map.cg, map.figure, map.item]) {
    for (const p of Object.values(section)) referenced.add((p.split(/[\\/]/).pop() || "").toLowerCase());
  }
  try {
    const entries = await tauri.listDir(imageCacheDir);
    for (const e of entries) {
      if (isAborted?.()) break;
      if (e.isDir) continue;
      const lower = e.name.toLowerCase();
      if (lower.startsWith("anchor_")) continue;
      // B69 的旁路参数元数据 `<图>.meta.json` 也带管理前缀，但它本就不在映射里，不能被当孤儿删掉
      if (lower.endsWith(".meta.json")) continue;
      if (!MANAGED_IMAGE_PREFIXES.some((pre) => lower.startsWith(pre))) continue;
      if (!referenced.has(lower)) {
        await tauri.removePath(e.path).catch(() => {});
        report.purgedFiles++;
      }
    }
  } catch {
    /* 目录不存在等 */
  }

  const aborted = isAborted?.() === true;
  report.aborted = aborted;
  await updateAssetMap(outputDir, (assets) => {
    assets.bg = map.bg;
    assets.cg = map.cg;
    assets.figure = map.figure;
    assets.item = map.item;
  });
  log({
    step: "图像",
    message: aborted
      ? `无效素材清理已中断：已完成部分（剪枝 ${report.prunedRefs} 项，迁移旧版 CG ${report.migratedCg} 项，删除孤儿文件 ${report.purgedFiles} 个，清理缺文件映射 ${report.missingDropped} 项）`
      : `无效素材清理完成：剪枝过期映射 ${report.prunedRefs} 项，迁移旧版 CG ${report.migratedCg} 项，删除孤儿文件 ${report.purgedFiles} 个，清理缺文件映射 ${report.missingDropped} 项（缺失项下次运行自动补生成）`,
    level: aborted ? "warn" : "success",
    at: Date.now(),
  });
  return report;
}
