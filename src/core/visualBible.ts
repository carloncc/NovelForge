import { chatCompletion, chatVision, extractJson, generateImage, ReferenceImageError } from "../api/openaiCompatible";
import { setLlmConcurrency } from "../api/openaiCompatible";
import { tauri } from "../utils/tauri";
import { errMsg } from "../utils/errors";
import { extname, normalizePath, safeFilename } from "../utils/path";
import { imageMimeForBase64, imageMimeForPath } from "../utils/mime";
import { t } from "../i18n";
import { buildImageTasks, figureCostumeEntries, stripBackground } from "./images";
import { sanitizePrompt, appendSafeStyleSuffix } from "../utils/promptRewriter";
import { classifyError } from "../utils/errorClassifier";
import { log as logger } from "../utils/logger";
import { concurrencyFor } from "../stores/configMigration";
import type {
  ApiConfig,
  CharacterCard,
  CharacterCostume,
  ExtractionResult,
  ImageReference,
  NovelDoc,
  ProjectVisualBible,
  StyleSource,
  VisualBibleCacheBinding,
  VisualBibleCharacter,
  VisualBibleCostumeSheet,
  VisualBiblePendingInvalidation,
  VisualInputSignature,
} from "./types";
import { updateAssetMap } from "./assetMap";
import { contentHash64 as visualInputHash } from "./ids";

const VISUAL_BIBLE_VERSION = 1 as const;
const NOVEL_CHUNK_LIMIT = 12_000;
const SUMMARY_BATCH_LIMIT = 12_000;
const MAX_IMAGE_BASE64_LENGTH = 48_000_000;

interface VisualBibleLoadResult {
  visualBible: ProjectVisualBible | null;
  warnings: string[];
}

interface VisualBibleFingerprintInput {
  novel: NovelDoc;
  characters: CharacterCard[];
  styleSource: StyleSource;
  styleDescription: string;
  sourceReferenceB64?: string;
  characterReferenceB64?: Record<string, string>;
}

interface VisualBibleApprovalResult {
  valid: boolean;
  errors: string[];
}

export class VisualBibleApprovalRequiredError extends Error {
  readonly code = "VISUAL_BIBLE_APPROVAL_REQUIRED" as const;

  constructor(message = "视觉守门尚未确认或已经失效，请先完成风格与角色三视图确认") {
    super(`VISUAL_BIBLE_APPROVAL_REQUIRED: ${message}`);
    this.name = "VisualBibleApprovalRequiredError";
  }
}

export class CharacterAssetKeyConflictError extends Error {
  readonly code = "CHARACTER_ASSET_KEY_CONFLICT" as const;

  constructor(message: string) {
    super(`CHARACTER_ASSET_KEY_CONFLICT: ${message}`);
    this.name = "CharacterAssetKeyConflictError";
  }
}

export interface VisualBibleImageInput {
  sourcePath?: string;
  dataB64?: string;
  mime: string;
}

export interface VisualBibleServiceDependencies {
  chatText: (
    cfg: ApiConfig,
    system: string,
    user: string,
    options?: { maxTokens?: number; temperature?: number; json?: boolean },
  ) => Promise<string>;
  chatVision: (
    cfg: ApiConfig,
    system: string,
    user: string,
    imageB64: string,
    options?: { imageMime?: string; maxTokens?: number; temperature?: number },
  ) => Promise<string>;
  generateImage: (
    cfg: ApiConfig,
    prompt: string,
    options: { references?: ImageReference[]; size?: string; seed?: number; negativePrompt?: string },
  ) => Promise<{ dataB64: string; mime: string }>;
}

interface VisualBibleDraftBase {
  outputDir: string;
  novel: NovelDoc;
  cards: ExtractionResult;
  imageCfg: ApiConfig;
  characterReferences?: Record<string, VisualBibleImageInput>;
  /** 生成进度回调：phase 为 "style"（风格分析）| "threeview"（角色三视图） */
  onProgress?: (phase: "style" | "threeview", done: number, total: number) => void;
  /** 每张成品图落盘后回调（画风基准 / 角色三视图 / 换装三视图）。
   *  onProgress 按「角色」计数，反映不了换装三视图——草稿实际出图数远大于角色数
   *  （25 角色 + 92 套服装 = 118 张），用户看不到真实进度与总量，故补一个按张计的通道。 */
  onImageProgress?: (done: number, total: number, label: string) => void;
  /** 取消信号：返回 true 时在下一个调度点中止（已完成的内容按各自语义保留或丢弃） */
  isAborted?: () => boolean;
}

type CreateVisualBibleDraftInput = VisualBibleDraftBase & (
  | {
    styleSource: "reference_image";
    visionCfg: ApiConfig;
    styleReference: VisualBibleImageInput;
  }
  | {
    styleSource: "novel_analysis";
    llmCfg: ApiConfig;
  }
);

interface StyleRewriteRequest {
  llmCfg: ApiConfig;
  instruction?: string;
  dependencies?: VisualBibleServiceDependencies;
  currentFingerprint?: string;
}

interface CharacterSheetRegenerationRequest {
  character: CharacterCard;
  imageCfg: ApiConfig;
  dependencies?: VisualBibleServiceDependencies;
}

interface StyleReferenceReplacementRequest {
  visionCfg: ApiConfig;
  image: VisualBibleImageInput;
  dependencies?: VisualBibleServiceDependencies;
  currentFingerprint?: string;
}

interface VisualBibleApprovalRequest {
  novel: NovelDoc;
  characters: CharacterCard[];
  now?: () => string;
}

interface LegacyMigration {
  card: CharacterCard;
  relativePath: string;
}

interface VisualBibleMutation {
  bible: ProjectVisualBible;
  cards?: CharacterCard[];
  afterPublish?: () => Promise<void>;
  /**
   * B81：显式「发布后拒绝」——清单仍按 commit 语义落盘（通常是 status=stale），
   * 全部提交动作完成后调用方收到带此消息的错误并展示给用户。
   * 旧实现把拒绝塞进 afterPublish 抛错，与「缓存失效等真实副作用失败」混在一起且理由不可见。
   */
  rejection?: string;
}

/** B79：发布前检测到清单被并发写入且本事务基于旧快照时抛出，提示刷新重试而不是静默覆盖。 */
class VisualBibleConcurrencyError extends Error {
  readonly code = "VISUAL_BIBLE_CONCURRENCY" as const;

  constructor(message: string) {
    super(`VISUAL_BIBLE_CONCURRENCY: ${message}`);
    this.name = "VisualBibleConcurrencyError";
  }
}

/** B81：发布后拒绝（清单已落盘为 stale）的显式错误 */
class VisualBibleMutationRejectedError extends Error {
  readonly code = "VISUAL_BIBLE_MUTATION_REJECTED" as const;

  constructor(message: string) {
    super(`VISUAL_BIBLE_MUTATION_REJECTED: ${message}（清单已按拒绝语义落盘，刷新即可看到最新状态）`);
    this.name = "VisualBibleMutationRejectedError";
  }
}

let artifactSequence = 0;
const visualBiblePublishQueues = new Map<string, Promise<ProjectVisualBible>>();

const CHARACTER_TASK_OPTIONS = {
  styleAnchor: false,
  figureEmotions: true,
  threeView: true,
  actions: true,
} as const;

interface CharacterAssetKeyOwner {
  index: number;
  characterId: string;
}

const DEFAULT_DEPENDENCIES: VisualBibleServiceDependencies = {
  async chatText(cfg, system, user, options) {
    const response = await chatCompletion(cfg, [
      { role: "system", content: system },
      { role: "user", content: user },
    ], options);
    return response.content;
  },
  chatVision,
  generateImage,
};

export function visualBibleDir(outputDir: string): string {
  const normalized = normalizePath(outputDir).replace(/\/$/, "");
  if (!normalized) throw new Error("Visual bible output directory is empty");
  return `${normalized}/.novel2vn/visual-bible`;
}

export function visualBibleManifestPath(outputDir: string): string {
  return `${visualBibleDir(outputDir)}/visual-bible.json`;
}

export function visualBiblePath(outputDir: string, storedPath: string): string {
  return visualBibleArtifactPath(visualBibleDir(outputDir), storedPath);
}

const VISUAL_BIBLE_IMAGE_RE = /\.(png|jpe?g|webp)$/i;

/**
 * 视觉守门目录里**当前清单不再引用**的产物（历史修订 / 孤儿文件）。
 *
 * 每次重跑守门（重建草稿、重生成某个角色、同步服装锚点）都会生成一批带新修订号的文件，
 * 旧修订留在盘上不再被引用。实测某项目：169 张 / 228 MB 里只有 26 张 / 33 MB 是清单引用的，
 * 其余 143 张（195 MB）全是历史修订——含每次重跑都存一份的 style-reference.jpg。
 *
 * 判据是"清单里出现过没有"：递归扫清单 JSON 里的所有图片路径字符串，
 * 比逐个字段列举更不容易漏（三视图/服装锚点/参考图/风格参考/待失效条目都在里面）。
 * 清单读不出来时**一个文件都不动**（未知即不删）。
 */
export async function listStaleVisualBibleArtifacts(
  outputDir: string,
): Promise<{ files: { path: string; size: number }[]; bytes: number }> {
  const dir = visualBibleDir(outputDir);
  if (!(await tauri.pathExists(dir).catch(() => false))) return { files: [], bytes: 0 };
  const referenced = new Set<string>();
  try {
    const { text } = await tauri.readTextFile(visualBibleManifestPath(outputDir));
    const walk = (value: unknown): void => {
      if (typeof value === "string") {
        if (VISUAL_BIBLE_IMAGE_RE.test(value)) {
          const base = normalizePath(value).split("/").pop();
          if (base) referenced.add(base);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (value && typeof value === "object") {
        for (const item of Object.values(value as Record<string, unknown>)) walk(item);
      }
    };
    walk(JSON.parse(text));
  } catch {
    return { files: [], bytes: 0 };
  }
  const files: { path: string; size: number }[] = [];
  let bytes = 0;
  const visit = async (current: string): Promise<void> => {
    const entries = await tauri.listDir(current).catch(() => []);
    for (const entry of entries) {
      if (entry.isDir) {
        await visit(entry.path);
        continue;
      }
      if (!VISUAL_BIBLE_IMAGE_RE.test(entry.name) || referenced.has(entry.name)) continue;
      const size = Number.isFinite(entry.size) ? entry.size : 0;
      files.push({ path: entry.path, size });
      bytes += size;
    }
  };
  await visit(dir);
  return { files, bytes };
}

/** 删除上一条列出的旧修订产物；逐个删除，失败的只计数不抛（不阻断其余清理） */
export async function purgeStaleVisualBibleArtifacts(
  outputDir: string,
): Promise<{ deleted: number; bytes: number; failed: number }> {
  const stale = await listStaleVisualBibleArtifacts(outputDir);
  let deleted = 0;
  let bytes = 0;
  let failed = 0;
  for (const file of stale.files) {
    try {
      await tauri.removePath(file.path);
      deleted++;
      bytes += file.size;
    } catch {
      failed++;
    }
  }
  return { deleted, bytes, failed };
}

function visualBibleArtifactPath(artifactDir: string, storedPath: string): string {
  const normalized = normalizePath(storedPath.trim());
  if (!isProjectLocalPath(normalized)) throw new Error(`Visual bible path must be project-local: ${storedPath}`);
  return `${normalizePath(artifactDir).replace(/\/$/, "")}/${normalized.replace(/^\.\//, "")}`;
}

function sanitizeVisualBibleId(id: string): string {
  return safeFilename(id, 80) || "character";
}

function canonicalThreeViewPath(characterId: string): string {
  return `threeview_${sanitizeVisualBibleId(characterId)}.png`;
}

/** 单套服装三视图锚点的规范存储路径（与默认装三视图 / 换装立绘均不冲突） */
export function canonicalCostumeSheetPath(characterId: string, costumeId: string): string {
  return `threeview_${sanitizeVisualBibleId(characterId)}_ct_${sanitizeVisualBibleId(costumeId)}.png`;
}

function canonicalCharacterReferencePath(characterId: string, extension: string): string {
  return `character-reference_${sanitizeVisualBibleId(characterId)}${normalizeImageExtension(extension)}`;
}

function canonicalStyleReferencePath(extension: string): string {
  return `style-reference${normalizeImageExtension(extension)}`;
}

function revisionedArtifactPath(basePath: string, revision: string): string {
  const extension = extname(basePath);
  return `${basePath.slice(0, -extension.length)}.rev-${revision}${extension}`;
}

function normalizeStyleDescription(description: string): string {
  return description.trim().replace(/\s+/g, " ");
}

function requireNonEmptyStyle(styleText: string, operation: string): string {
  const normalized = normalizeStyleDescription(styleText);
  if (!normalized) throw new Error(`${operation} returned an empty style description`);
  if (normalized.length > 4_000) throw new Error(`${operation} returned an excessively long style description`);
  return normalized;
}

async function resolveImageInput(image: VisualBibleImageInput): Promise<{ dataB64: string; mime: string }> {
  const hasPath = !!image.sourcePath?.trim();
  const hasData = !!image.dataB64?.trim();
  if (hasPath === hasData) throw new Error("An image input must provide exactly one of sourcePath or dataB64");
  const parsed = hasPath
    ? parseLegacyImage(await tauri.readFileBase64(image.sourcePath!))
    : parseLegacyImage(image.dataB64!);
  const mime = normalizeImageMime(image.mime || parsed.mime);
  return { dataB64: parsed.dataB64, mime };
}

function imageExtension(image: VisualBibleImageInput): string {
  const pathExtension = image.sourcePath ? extname(image.sourcePath) : "";
  return normalizeImageExtension(pathExtension || image.mime);
}

async function readReferenceFile(path: string, label: string): Promise<{ dataB64: string; mime: string }> {
  if (!(await tauri.pathExists(path).catch(() => false))) {
    throw new ReferenceImageError(`${label} is missing: ${path}`, "REFERENCE_MISSING");
  }
  try {
    const dataB64 = await tauri.readFileBase64(path);
    if (!dataB64.trim()) throw new Error("empty file");
    return { dataB64, mime: imageMimeForPath(path) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReferenceImageError(`${label} could not be read: ${path} (${reason})`, "REFERENCE_MISSING");
  }
}

async function persistImageInput(artifactDir: string, relativePath: string, image: VisualBibleImageInput): Promise<string> {
  const destination = visualBibleArtifactPath(artifactDir, relativePath);
  if (await tauri.pathExists(destination).catch(() => false)) {
    throw new Error(`Refusing to overwrite immutable visual-bible artifact: ${relativePath}`);
  }
  const resolved = await resolveImageInput(image);
  if (!hasSupportedImageSignature(resolved.dataB64)) throw new Error(`Image input is not a supported PNG, JPEG, or WebP image: ${relativePath}`);
  if (image.sourcePath && normalizePath(image.sourcePath) !== normalizePath(destination)) {
    await tauri.copyFile(image.sourcePath, destination);
  } else {
    await tauri.writeFileBase64(destination, resolved.dataB64);
  }
  if (!(await tauri.pathExists(destination).catch(() => false))) throw new Error(`Failed to persist image: ${relativePath}`);
  return destination;
}

async function writeGeneratedImage(path: string, image: { dataB64: string; mime: string }): Promise<void> {
  normalizeImageMime(image.mime);
  const parsed = parseLegacyImage(image.dataB64);
  if (!hasSupportedImageSignature(parsed.dataB64)) throw new Error(`Generated artifact is not a supported PNG, JPEG, or WebP image: ${path}`);
  if (await tauri.pathExists(path).catch(() => false)) throw new Error(`Refusing to overwrite immutable visual-bible artifact: ${path}`);
  await tauri.writeFileBase64(path, parsed.dataB64);
}

export async function analyzeReferenceStyle(
  visionCfg: ApiConfig,
  image: VisualBibleImageInput,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
): Promise<string> {
  const resolved = await resolveImageInput(image);
  const description = await dependencies.chatVision(
    visionCfg,
    "You are an art director. Analyze only visible style, never infer story facts or identify people.",
    "Return one concise English image-generation prompt suffix covering medium, linework, color treatment, palette, lighting, texture, and camera language. Do not describe the depicted people or objects.",
    resolved.dataB64,
    { imageMime: resolved.mime, maxTokens: 800, temperature: 0.1 },
  );
  return requireNonEmptyStyle(description, "Reference-image analysis");
}

function chunkNovelForStyleAnalysis(novel: NovelDoc, maxChars = NOVEL_CHUNK_LIMIT): string[] {
  if (!Number.isInteger(maxChars) || maxChars < 500) throw new Error("Novel style chunk limit must be at least 500 characters");
  const chunks: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const chapter of novel.chapters.filter((entry) => entry.enabled !== false).sort((a, b) => a.index - b.index)) {
    const heading = `[Chapter ${chapter.index + 1}: ${chapter.title}]\n`;
    const text = chapter.text.replace(/\r\n/g, "\n");
    if (!text.trim()) continue;
    let offset = 0;
    while (offset < text.length || (text.length === 0 && offset === 0)) {
      const prefix = offset === 0 ? heading : `[Chapter ${chapter.index + 1} continued]\n`;
      const capacity = Math.max(1, maxChars - prefix.length);
      const piece = text.slice(offset, offset + capacity);
      const section = prefix + piece;
      if (current && current.length + 2 + section.length > maxChars) flush();
      if (section.length >= maxChars) {
        flush();
        chunks.push(section.slice(0, maxChars));
      } else {
        current += `${current ? "\n\n" : ""}${section}`;
      }
      if (!text.length) offset = 1;
      else offset += piece.length;
    }
  }
  flush();
  return chunks;
}

function styleSummaryBatches(summaries: string[]): string[] {
  const batches: string[] = [];
  let current = "";
  for (const summary of summaries) {
    const numbered = `${current ? "\n" : ""}${summary}`;
    if (current && current.length + numbered.length > SUMMARY_BATCH_LIMIT) {
      batches.push(current);
      current = summary;
    } else {
      current += numbered;
    }
  }
  if (current) batches.push(current);
  return batches;
}

async function reduceStyleSummaries(
  llmCfg: ApiConfig,
  initialSummaries: string[],
  dependencies: VisualBibleServiceDependencies,
  concurrency = concurrencyFor(llmCfg, "llm"),
  isAborted?: () => boolean,
): Promise<string[]> {
  let summaries = initialSummaries;
  while (summaries.join("\n").length > SUMMARY_BATCH_LIMIT) {
    // 1443：风格分析阶段此前全程无中止通道，点取消后按钮无反应。worker 取下一批前检查。
    if (isAborted?.()) throw new Error("已中止");
    const batches = styleSummaryBatches(summaries);
    const reduced: string[] = new Array(batches.length);
    let batchIdx = 0;
    const worker = async (): Promise<void> => {
      while (batchIdx < batches.length) {
        // 1443：同上，归约 worker 逐批检查，中止后不再调度后续 LLM 调用。
        if (isAborted?.()) throw new Error("已中止");
        const i = batchIdx++;
        const merged = await dependencies.chatText(
          llmCfg,
          "You merge visual-development evidence. Preserve recurring and distinctive traits; do not add plot or characters.",
          `STYLE EVIDENCE BATCH\n${batches[i]}\n\nReturn a terse English list covering era, genre, mood, palette, medium, linework, color treatment, lighting, texture, and camera traits.`,
          { maxTokens: 1200, temperature: 0.1 },
        );
        reduced[i] = requireNonEmptyStyle(merged, "Novel style evidence reduction").slice(0, 800);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
    summaries = reduced;
  }
  return summaries;
}

export async function analyzeNovelStyle(
  llmCfg: ApiConfig,
  novel: NovelDoc,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
  concurrency = concurrencyFor(llmCfg, "llm"),
  onProgress?: (done: number, total: number) => void,
  isAborted?: () => boolean,
): Promise<string> {
  const chunks = chunkNovelForStyleAnalysis(novel);
  if (!chunks.length) throw new Error("The novel has no enabled chapter text to analyze");
  // 分段分析并发生成（并发数来自文本 API 配置），避免超长小说串行分析耗时十几分钟
  const summaries: string[] = new Array(chunks.length);
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < chunks.length) {
      // 1443：风格分析阶段此前无人读取中止信号，取消后毫无反应。取下一段前检查，
      // 已发出的请求完成后不再调度新的，中止延迟最多为单个 chunk 的 LLM 耗时。
      if (isAborted?.()) throw new Error("已中止");
      const index = idx++;
      const summary = await dependencies.chatText(
        llmCfg,
        "You extract visual direction from fiction for a production art bible. Do not summarize plot.",
        `Analyze excerpt ${index + 1}/${chunks.length}. Extract only era, genre, mood, recurring palette, medium, linework, color treatment, lighting, texture, and camera traits. Be terse.\n\nNOVEL EXCERPT\n${chunks[index]}`,
        { maxTokens: 1200, temperature: 0.1 },
      );
      summaries[index] = requireNonEmptyStyle(summary, `Novel style analysis chunk ${index + 1}`).slice(0, 800);
      onProgress?.(index + 1, chunks.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker()));
  // 1443：归约前再检查一次，避免分析完成后、综合前oreg的窗口继续花钱做综合。
  if (isAborted?.()) throw new Error("已中止");
  const reducedSummaries = await reduceStyleSummaries(llmCfg, summaries, dependencies, concurrency, isAborted);
  const synthesisInput = reducedSummaries.map((summary, index) => `${index + 1}. ${summary}`).join("\n");
  // 1443：综合是最后一次 LLM 调用，调用前同样检查中止。
  if (isAborted?.()) throw new Error("已中止");
  const finalStyle = await dependencies.chatText(
    llmCfg,
    "You are a visual-development lead. Consolidate evidence without inventing characters, plot, or branded artist names.",
    `STYLE SUMMARIES\n${synthesisInput}\n\nReturn exactly one concise English image-generation prompt suffix (maximum 80 words). Cover medium, linework, color treatment, palette, lighting, texture, and camera language. No headings or explanation.`,
    { maxTokens: 800, temperature: 0.15 },
  );
  return requireNonEmptyStyle(finalStyle, "Novel style synthesis");
}

async function resolveCharacterReference(
  input: CreateVisualBibleDraftInput,
  card: CharacterCard,
  artifactDir: string,
  artifactRevision: string,
): Promise<{ relativePath?: string; dataB64?: string; mime?: string }> {
  const uploaded = input.characterReferences?.[card.id];
  if (uploaded) {
    const relativePath = revisionedArtifactPath(
      canonicalCharacterReferencePath(card.id, imageExtension(uploaded)),
      artifactRevision,
    );
    await persistImageInput(artifactDir, relativePath, uploaded);
    return { relativePath, dataB64: (await resolveImageInput(uploaded)).dataB64, mime: uploaded.mime };
  }
  if (card.referenceImagePath) {
    const sourcePath = visualBiblePath(input.outputDir, card.referenceImagePath);
    const sourceReference = await readReferenceFile(sourcePath, `Character reference for ${card.id}`);
    const relativePath = revisionedArtifactPath(
      canonicalCharacterReferencePath(card.id, extname(card.referenceImagePath)),
      artifactRevision,
    );
    await tauri.copyFile(sourcePath, visualBibleArtifactPath(artifactDir, relativePath));
    return {
      relativePath,
      dataB64: sourceReference.dataB64,
      mime: sourceReference.mime,
    };
  }
  if (card.referenceImage) {
    const parsed = parseLegacyImage(card.referenceImage);
    const relativePath = revisionedArtifactPath(
      canonicalCharacterReferencePath(card.id, parsed.mime),
      artifactRevision,
    );
    await tauri.writeFileBase64(visualBibleArtifactPath(artifactDir, relativePath), parsed.dataB64);
    return {
      relativePath,
      dataB64: parsed.dataB64,
      mime: parsed.mime,
    };
  }
  return {};
}

/** 为角色每套服装生成独立三视图锚点：以默认装三视图为身份参考，保证换装后脸/体/装一致。
 * 单套失败不阻断草稿（该服装换装立绘回退用默认装三视图）。 */
async function generateCostumeSheets(
  imageCfg: ApiConfig,
  card: CharacterCard,
  baseSheetPath: string,
  styleDescription: string,
  styleReference: ImageReference,
  artifactDir: string,
  artifactRevision: string,
  dependencies: VisualBibleServiceDependencies,
  /** 每落盘一张图回调一次（草稿创建用来报「第 n 张 / 共 m 张」）；其他调用方不传即可 */
  reportImage?: (label: string) => void,
): Promise<Record<string, VisualBibleCostumeSheet>> {
  const sheets: Record<string, VisualBibleCostumeSheet> = {};
  // B73：失败列表集中记录，循环后统一 warn（旧实现空 catch 吞错，锚点缺失且无任何原因可见）
  const failedCostumes: { costumeId: string; name: string; reason: string }[] = [];
  // 只为**会产生换装立绘**的服装建锚点（角色图片档位预算，见 core/figureBudget.ts）：
  // 次要角色/路人的服装差分本就被预算裁掉，给它们建锚点等于花三视图的钱买一张没人用的图。
  // 与 buildImageTasks 的 figureCostumeEntries 是同一个函数，两边不可能对不上。
  for (const ct of figureCostumeEntries(card, { detail: "full", threeView: true })) {
    const ctPrompt = normalizeStyleDescription(ct.prompt || "");
    if (!ctPrompt) continue;
    try {
      const baseSheet = await readReferenceFile(
        visualBibleArtifactPath(artifactDir, baseSheetPath),
        `Base three-view for ${card.id}`,
      );
      const generated = await generateImageWithModerationRetry(
        imageCfg,
        characterThreeViewPrompt(ctPrompt, styleDescription),
        {
          references: [
            { role: "identity", ...baseSheet, sourcePath: visualBibleArtifactPath(artifactDir, baseSheetPath), required: true },
            styleReference,
          ],
          size: "1024x1024",
        },
        dependencies,
      );
      const ctPath = revisionedArtifactPath(canonicalCostumeSheetPath(card.id, ct.id), artifactRevision);
      await writeGeneratedImage(visualBibleArtifactPath(artifactDir, ctPath), generated);
      sheets[ct.id] = { threeViewPath: ctPath, prompt: ctPrompt, revision: 1, approved: false };
      reportImage?.(`${card.id}/${ct.id}`);
    } catch (e) {
      // 服装三视图失败不阻断：该服装换装立绘回退用默认装三视图
      failedCostumes.push({
        costumeId: ct.id,
        name: ct.name || ct.id,
        reason: errMsg(e).slice(0, 200),
      });
    }
  }
  if (failedCostumes.length) {
    logger.warn("visualBible", "服装三视图锚点生成失败（换装立绘将回退默认装三视图）", {
      characterId: card.id,
      failed: failedCostumes,
    });
  }
  return sheets;
}

/**
 * 三视图提示词。
 *
 * ⚠️ 参考图的用途必须写在提示词里：参考图是以「裸 base64 数组」发给模型的
 * （api/universal.ts 只发图、不发 role，routeImageReferences 的排序也只影响发送顺序），
 * 模型自己分不清哪张是人物、哪张是画风。只写 "the same person" 时它会取两张的折中，
 * 于是**带参考图的角色被那张参考图自己的配色/笔触/光照带跑，画风与不带参考图的角色不一致**。
 *
 * 调用点全部按 [身份?, 画风] 组装（与 providers.ts rolePriority identity→style→structure 一致），
 * 即画风图恒在最后一张，故此处按位置描述是安全的；若将来加入 structure 参考图，
 * 需同步调整下面的措辞（它会排在画风之后）。
 */
function characterThreeViewPrompt(identityPrompt: string, styleDescription: string): string {
  const identity = stripBackground(normalizeStyleDescription(identityPrompt));
  // 风格描述同样剥背景词：LLM 综合的风格里可能带 "soft gradient background" 之类，
  // 不剥会与后面的纯绿幕后缀冲突（环境采样图那边要完整风格，不动它，只在这里剥）
  const style = stripBackground(normalizeStyleDescription(styleDescription));
  const referenceRoles =
    "Reference images are attached in this order: the character identity reference(s) first, the art-style reference last. " +
    "Take ONLY the person's face, hair, build and clothing from the identity reference(s). " +
    "Take the art style — line work, palette, shading, rendering and lighting — exclusively from the art-style reference, " +
    "and do not let the identity image's own art style, palette or lighting influence the result. " +
    "All three views must share one single consistent art style.";
  return `${identity}. ${style}. ${referenceRoles} Character turnaround sheet showing exactly the same person in front, side, and back orthographic full-body views, neutral pose, consistent proportions and clothing, solid chroma key green background (pure #00FF00 green filling the entire background, no gradient, no pattern, no text), no extra figures, no text.`;
}

/**
 * 视觉守门图像生成的内容审查自动改写重试（与 images.ts runImageTask 同阶梯的无 LLM 版）：
 * 原提示词 → 规则改写（sanitizePrompt）→ 追加全年龄安全后缀，全程最多 3 次尝试。
 * 非审查错误直接抛出；改写后仍失败时抛出原错误（调用方展示原始 400 文案）。
 */
/**
 * 内容审查阶梯的「下一步提示词」纯函数（#1562，导出便于单测）。
 *
 * 返回 null 表示**这一阶改写没有推进**：此时再发一次就是同一个请求，必定同样被拒，
 * 属纯烧钱的付费调用，调用方应直接抛出而不是重试。
 *
 * 背景：appendSafeStyleSuffix 自 #1560 起是幂等的，于是「后缀分支」
 * （sanitizePrompt 没改动提示词——干净提示词的常见情形）在第 1 阶追加之后，
 * 第 2 阶的追加是空操作。实测该分支下会发出 3 次请求而只有 2 份不同提示词。
 *
 * @param stage 当前阶（0 = 首次改写，其后为追加安全后缀）
 * @param original 用户/任务给出的原始提示词（第 0 阶改写的输入）
 * @param current 当前实际使用的提示词
 */
export function nextModerationPrompt(stage: number, original: string, current: string): string | null {
  const next = stage === 0
    ? (() => {
        const { prompt: safe, replaced } = sanitizePrompt(original);
        return replaced === 0 || safe === original ? appendSafeStyleSuffix(safe) : safe;
      })()
    : appendSafeStyleSuffix(current);
  return next === current ? null : next;
}
async function generateImageWithModerationRetry(
  cfg: ApiConfig,
  prompt: string,
  options: { references?: ImageReference[]; size?: string; seed?: number; negativePrompt?: string },
  dependencies: VisualBibleServiceDependencies,
): Promise<{ dataB64: string; mime: string }> {
  let current = prompt;
  for (let stage = 0; ; stage++) {
    try {
      return await dependencies.generateImage(cfg, current, options);
    } catch (e) {
      const status = typeof (e as { status?: number }).status === "number"
        ? (e as { status?: number }).status
        : undefined;
      if (classifyError(e, status) !== "content_moderation" || stage >= 2) throw e;
      // #1562：改写若没有推进，就**别再发一次**（见 nextModerationPrompt 的说明）。
      const next = nextModerationPrompt(stage, prompt, current);
      if (next === null) throw e;
      current = next;
    }
  }
}

function characterImageTasks(character: CharacterCard) {
  return buildImageTasks([], {
    title: "",
    characters: [character],
    scenes: [],
    items: [],
  }, CHARACTER_TASK_OPTIONS);
}

export function validateCharacterAssetKeys(characters: CharacterCard[]): void {
  const taskOwners = new Map<string, CharacterAssetKeyOwner>();
  const fileOwners = new Map<string, CharacterAssetKeyOwner>();
  const storageOwners = new Map<string, CharacterAssetKeyOwner>();
  characters.forEach((character, index) => {
    productionActionIds(character);
    const currentOwner = { index, characterId: character.id };
    registerCharacterAssetKey(storageOwners, sanitizeVisualBibleId(character.id), "storage ID", currentOwner);
    for (const task of characterImageTasks(character)) {
      registerCharacterAssetKey(taskOwners, task.id, "task ID", currentOwner);
      registerCharacterAssetKey(fileOwners, task.fileName, "file name", currentOwner);
    }
  });
}

function registerCharacterAssetKey(
  owners: Map<string, CharacterAssetKeyOwner>,
  key: string,
  keyType: "task ID" | "file name" | "storage ID",
  currentOwner: CharacterAssetKeyOwner,
): void {
  const existingOwner = owners.get(key);
  if (existingOwner && existingOwner.index !== currentOwner.index) {
    throw new CharacterAssetKeyConflictError(
      `${keyType} "${key}" is produced by character "${existingOwner.characterId}" at index ${existingOwner.index} and character "${currentOwner.characterId}" at index ${currentOwner.index}`,
    );
  }
  owners.set(key, currentOwner);
}

function productionActionIds(character: CharacterCard): string[] {
  const actionIds = character.actions?.map((action) => action.id) ?? [];
  if (new Set(actionIds).size !== actionIds.length) {
    throw new CharacterAssetKeyConflictError(`task action IDs are duplicated within character "${character.id}"`);
  }
  return actionIds;
}

function characterWithHistoricalActions(bible: ProjectVisualBible, character: CharacterCard): CharacterCard {
  const currentActions = character.actions ?? [];
  productionActionIds(character);
  const currentIds = new Set(currentActions.map((action) => action.id));
  const historicalActions = (bible.characters[character.id]?.actionIds ?? [])
    .filter((actionId) => !currentIds.has(actionId))
    .map((actionId) => ({ id: actionId, name: actionId, prompt: actionId }));
  return { ...character, actions: [...currentActions, ...historicalActions] };
}

function characterCardFromVisualBible(characterId: string, character: VisualBibleCharacter): CharacterCard {
  return {
    id: characterId,
    name: characterId,
    appearance: "",
    clothing: "",
    personality: "",
    voiceDesc: "",
    imagePrompt: character.prompt,
    threeViewPrompt: character.prompt,
    actions: character.actionIds?.map((actionId) => ({ id: actionId, name: actionId, prompt: actionId })),
    color: "#000000",
  };
}

function characterCardsFromVisualBible(
  bible: Pick<ProjectVisualBible, "characters">,
  replacement?: CharacterCard,
): CharacterCard[] {
  return Object.entries(bible.characters).map(([characterId, character]) => (
    replacement?.id === characterId ? replacement : characterCardFromVisualBible(characterId, character)
  ));
}

async function createDraftStyle(
  input: CreateVisualBibleDraftInput,
  dependencies: VisualBibleServiceDependencies,
  artifactDir: string,
  artifactRevision: string,
): Promise<{ description: string; referencePath: string; sourceReferenceB64?: string }> {
  if (input.styleSource === "reference_image") {
    const resolved = await resolveImageInput(input.styleReference);
    const referencePath = revisionedArtifactPath(
      canonicalStyleReferencePath(imageExtension(input.styleReference)),
      artifactRevision,
    );
    await persistImageInput(artifactDir, referencePath, input.styleReference);
    const description = await analyzeReferenceStyle(input.visionCfg, input.styleReference, dependencies);
    return { description, referencePath, sourceReferenceB64: resolved.dataB64 };
  }

  const description = await analyzeNovelStyle(
    input.llmCfg,
    input.novel,
    dependencies,
    concurrencyFor(input.llmCfg, "llm"),
    (done, total) => input.onProgress?.("style", done, total),
    // 1443：风格分析阶段透传中止信号，否则取消按钮在该阶段毫无反应。
    input.isAborted,
  );
  const referencePath = revisionedArtifactPath("style-sample.png", artifactRevision);
  const sample = await generateImageWithModerationRetry(
    input.imageCfg,
    `${description}. Environment-only visual style sample, no people, no characters, no faces, no text, coherent palette and lighting.`,
    { size: "1024x576" },
    dependencies,
  );
  await writeGeneratedImage(visualBibleArtifactPath(artifactDir, referencePath), sample);
  logger.info("visualBible", "画风基准图已生成（草稿第 1 张）", { path: referencePath });
  return { description, referencePath };
}

async function createDraftCharacters(
  input: CreateVisualBibleDraftInput,
  styleDescription: string,
  styleReferencePath: string,
  dependencies: VisualBibleServiceDependencies,
  artifactDir: string,
  artifactRevision: string,
): Promise<{ characters: Record<string, VisualBibleCharacter>; failures: { id: string; name: string; reason: string }[] }> {
  const characters: Record<string, VisualBibleCharacter> = {};
  const canonicalIds = new Set<string>();
  for (const card of input.cards.characters) {
    if (characters[card.id]) throw new Error(`Duplicate character ID in visual bible draft: ${card.id}`);
    const canonicalId = sanitizeVisualBibleId(card.id);
    if (canonicalIds.has(canonicalId)) throw new Error(`Character IDs collide in canonical storage: ${card.id}`);
    canonicalIds.add(canonicalId);
  }
  const styleArtifactPath = visualBibleArtifactPath(artifactDir, styleReferencePath);
  const styleArtifact = await readReferenceFile(styleArtifactPath, "Global style reference");
  const styleReference: ImageReference = {
    role: "style",
    ...styleArtifact,
    sourcePath: styleArtifactPath,
  };
  const concurrency = concurrencyFor(input.imageCfg, "image");
  const cards = input.cards.characters;
  // 守门出图总数 = 1 张画风基准 + 每角色 1 张三视图（#1518）。
  // 守门的职责是「确认人物形象」，一个角色一张图即可；换装三视图锚点属于正式生成的内容，
  // 由 ensureCostumeAnchors 在图片阶段按需补建，不再压在批准之前（旧实现 25 角色 + 92 套服装 = 118 张）。
  // #1519：草稿阶段免费认领孤儿三视图。
  // 清单只在**全部**出图成功后才落盘（publishVisualBibleMutation 的 work() 返回后才写 manifest），
  // 所以上一次草稿只要有一张图失败，整份就被丢弃——已付费生成的角色三视图会以孤儿文件
  // 留在产物目录里、没有任何清单指向它们。旧实现每次都重新出图 ⇒ 用户重跑要再付一遍全款。
  // （sync 路径早已用同一手法认领孤儿，草稿路径漏了。）
  const orphans = new Map<string, string>();
  for (const card of cards) {
    const orphan = await findOrphanThreeViewSheet(artifactDir, card.id);
    if (orphan) orphans.set(card.id, orphan);
  }
  if (orphans.size) {
    logger.info(
      "visualBible",
      `草稿认领 ${orphans.size} 张已有三视图（免 ${orphans.size} 次图像生成；来自上次未落盘的草稿，请在面板确认画风与本次一致）`,
      { adopted: [...orphans.keys()] },
    );
  }
  // #1520：单角色出图失败不再让整份草稿作废。
  // 旧实现一失全丢：清单只在**全部**角色成功后落盘，于是已付费的 N-1 张全部成孤儿，
  // 而且只要那个角色一直失败（如撞内容政策），用户永远拿不到草稿、也就永远无法推进。
  // 与 images.ts 图像阶段同口径（B74/2680：单任务失败只记录、继续跑完，结束前强制落盘）。
  const failures: { id: string; name: string; reason: string }[] = [];
  const imageTotal = 1 + (cards.length - orphans.size);
  let imageDone = 1; // 画风基准图已在 createDraftStyle 阶段落盘
  const reportImage = (label: string): void => {
    imageDone += 1;
    // 一张图一行日志：出图是长任务，用户要看到「第几张、哪一张」，而不是只有开始/结束两条
    logger.info("visualBible", `出图 ${imageDone}/${imageTotal}：${label}`, { label, done: imageDone, total: imageTotal });
    input.onImageProgress?.(imageDone, imageTotal, label);
  };
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < cards.length) {
      // 取消：草稿创建是「全有或全无」——中止直接抛，避免落盘半套角色草稿
      if (input.isAborted?.()) throw new Error("已中止");
      const pos = idx++;
      const card = cards[pos];
      const reference = await resolveCharacterReference(input, card, artifactDir, artifactRevision);
      const prompt = normalizeStyleDescription(card.threeViewPrompt || card.imagePrompt);
      // #1518：守门草稿不再生成换装三视图锚点（784e8e2 曾在此为每套服装多画一张，
      // 使 25 角色的草稿变成 118 张、全部发生在用户点「批准」之前）。
      // 锚点改由正式生成的 ensureCostumeAnchors 按需补建；缺失时换装立绘自动回退默认装三视图。
      const sourceRevision = reference.relativePath ? 1 : 0;
      const actionIds = productionActionIds(card);
      const adopted = orphans.get(card.id);
      let threeViewPath: string;
      if (adopted) {
        // #1519：认领孤儿三视图——不调 API，条目直接指向上次草稿留下的已付费文件。
        // 仍置 approved: false，画风是否合适由用户在面板逐张 accept 决定。
        threeViewPath = adopted;
      } else {
        try {
          const references: ImageReference[] = [
            ...(reference.dataB64 ? [{
              role: "identity" as const,
              dataB64: reference.dataB64,
              mime: reference.mime ?? "image/png",
              sourcePath: reference.relativePath,
              required: true,
            }] : []),
            { ...styleReference, required: !reference.dataB64 },
          ];
          const generated = await generateImageWithModerationRetry(input.imageCfg, characterThreeViewPrompt(prompt, styleDescription), {
            references,
            size: "1024x1024",
          }, dependencies);
          threeViewPath = revisionedArtifactPath(canonicalThreeViewPath(card.id), artifactRevision);
          await writeGeneratedImage(visualBibleArtifactPath(artifactDir, threeViewPath), generated);
          reportImage(card.id);
        } catch (e) {
          // #1520：记录并继续——其余角色照常出图，最后整份草稿照常落盘。
          // 失败的角色不建条目，面板会显示「缺三视图」，可用单角色「重新生成」补；
          // 下次重跑还会认领本批已落盘的图（#1519），不重复付费。
          failures.push({ id: card.id, name: card.name || card.id, reason: errMsg(e).slice(0, 200) });
          logger.warn("visualBible", `角色三视图生成失败（已跳过，其余角色照常出图）：${card.name || card.id}`, {
            characterId: card.id,
            error: errMsg(e).slice(0, 200),
          });
          input.onProgress?.("threeview", pos + 1, cards.length);
          continue;
        }
      }
      characters[card.id] = {
        ...(reference.relativePath ? { sourceReferencePath: reference.relativePath } : {}),
        threeViewPath,
        prompt,
        ...(actionIds.length ? { actionIds } : {}),
        approved: false,
        revision: 1,
        sourceRevision,
        sheetSourceRevision: sourceRevision,
      };
      input.onProgress?.("threeview", pos + 1, cards.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cards.length) }, () => worker()));
  if (failures.length) {
    logger.warn(
      "visualBible",
      `草稿完成，但 ${failures.length}/${cards.length} 个角色出图失败（其余已落盘，不会重复付费）：${failures.map((f) => f.name).join("、")}`,
      { failures },
    );
  }
  return { characters, failures };
}

export async function createVisualBibleDraft(
  input: CreateVisualBibleDraftInput,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
): Promise<ProjectVisualBible> {
  // 文本/视觉请求限流跟随各 API 自己的并发配置（各 API 互不影响）
  if (input.styleSource === "novel_analysis") {
    setLlmConcurrency(input.llmCfg, concurrencyFor(input.llmCfg, "llm"));
  } else if (input.styleSource === "reference_image") {
    setLlmConcurrency(input.visionCfg, concurrencyFor(input.visionCfg, "vision"));
  }
  validateCharacterAssetKeys(input.cards.characters);
  if (input.isAborted?.()) throw new Error("已中止");
  // #1520：部分失败时的取舍取决于磁盘上有没有清单（必须在 work 之前取，work 要跑几分钟）
  const hadManifest = await tauri.pathExists(visualBibleManifestPath(input.outputDir)).catch(() => false);
  const published = await mutateAndPublishVisualBible(input.outputDir, async (artifactDir, artifactRevision) => {
    const style = await createDraftStyle(input, dependencies, artifactDir, artifactRevision);
    if (input.isAborted?.()) throw new Error("已中止");
    const { characters, failures } = await createDraftCharacters(
      input,
      style.description,
      style.referencePath,
      dependencies,
      artifactDir,
      artifactRevision,
    );
    // #1520：部分失败时的取舍——
    // 磁盘上已有清单（含已批准）：保持旧行为整单不发布，绝不拿半套草稿冲掉用户的清单
    //   （既有回归 testDraftAndManifestFailuresPreservePublishedBible 锁的就是这条）。
    //   已付费的图仍是可认领的孤儿，下次重跑免费复用（#1519），不重复付费。
    // 磁盘上什么都没有（首次草稿）：照常落盘已完成的部分——否则某个角色一直失败时
    //   用户永远拿不到草稿、也永远无法在面板上单独补那一个。
    if (failures.length && hadManifest) {
      throw new Error(
        `草稿创建失败：${failures.length} 个角色未出图（${failures.map((f) => `${f.name}：${f.reason}`).join("；")}）；已保留原有清单未改动。已生成的图片保留在磁盘，重跑会免费复用。`,
      );
    }
    // 1443：中止窗口——角色循环的中止检查只在每次迭代顶部，最后一个角色生成期间
    // 点「中止」时循环已结束、不再检查，Promise.all 正常 resolve 后草稿会被完整发布，
    // 而面板只看外部 flag 报「未保存任何内容」，用户重来再付一次全款。
    // 在构造 draft 落盘前补一次检查：中止则抛，整单不发布，与面板文案一致。
    if (input.isAborted?.()) throw new Error("已中止");
    const draft: ProjectVisualBible = {
      version: VISUAL_BIBLE_VERSION,
      status: "draft",
      styleSource: input.styleSource,
      styleDescription: style.description,
      styleReferencePath: style.referencePath,
      characters,
      inputFingerprint: computeVisualBibleFingerprint({
        novel: input.novel,
        characters: input.cards.characters,
        styleSource: input.styleSource,
        styleDescription: style.description,
        sourceReferenceB64: style.sourceReferenceB64,
        characterReferenceB64: await readCharacterReferencePayloads(artifactDir, characters),
      }),
      pendingInvalidation: { scope: "global" },
    };
    return {
      bible: draft,
      cards: input.cards.characters,
      afterPublish: () => invalidateGlobalCaches(input.outputDir),
    };
  });
  return published;
}

/**
 * 正式生成阶段的换装锚点按需补建（#1518）。
 *
 * 守门草稿只出「一个角色一张三视图」——守门的职责是确认人物形象，一个角色一张图即可。
 * 换装三视图锚点属于正式生成的内容：真正要用到时才补，避免批准前就为全部服装付费。
 * （784e8e2 曾在草稿里为每套服装多画一张，25 角色 + 92 套服装 = 118 张，
 *  全部发生在用户点「批准」之前。）
 *
 * 只补「有 prompt 且尚无锚点」的服装；锚点缺失时换装立绘本就会回退默认装三视图
 * （images.ts resolveImageTaskReferences 的 candidates 回退链），故本函数失败不阻断正式生成。
 *
 * #1519：与草稿同一口径——先认领磁盘上已有的锚点文件（上一次因某套失败而整单未落盘的付费产物），
 * 只对真正缺的服装发起生成，重跑不重复付费。
 *
 * @returns created 本次新建的锚点数；adopted 免费认领的锚点数；failed 有 prompt 但没画出来的服装数
 */
export async function ensureCostumeAnchors(
  outputDir: string,
  cards: CharacterCard[],
  imageCfg: ApiConfig,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
  onImage?: (label: string) => void,
  isAborted?: () => boolean,
): Promise<{ created: number; adopted: number; failed: number }> {
  const loaded = await loadVisualBible(outputDir, cards.map((card) => card.id));
  const bible = loaded.visualBible;
  // 只有已批准的守门才有换装锚点可言；草稿/过期状态由既有流程（批准/重建）处理
  if (!bible || bible.status !== "approved") return { created: 0, adopted: 0, failed: 0 };

  const pendingFor = (card: CharacterCard): CharacterCostume[] => {
    const character = bible.characters[card.id];
    if (!character?.threeViewPath) return [];
    // 与 generateCostumeSheets 同一份清单（含档位预算）：预算外的服装不在这里排队，
    // 否则「缺锚点 → 补建 → 被预算跳过 → 下次仍算缺」会每轮重扫一遍却永远补不上。
    return figureCostumeEntries(card, { detail: "full", threeView: true }).filter((ct) => {
      const prompt = normalizeStyleDescription(ct.prompt || "");
      return !!prompt && !character.costumeSheets?.[ct.id]?.threeViewPath;
    });
  };
  if (!cards.some((card) => pendingFor(card).length > 0)) return { created: 0, adopted: 0, failed: 0 };

  const styleReferencePath = visualBiblePath(outputDir, bible.styleReferencePath);
  const styleReference = await readReferenceFile(styleReferencePath, "Global style reference");
  let created = 0;
  let adopted = 0;
  let failed = 0;

  await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const next = cloneVisualBible(bible);
    // 列一次目录，供本轮所有换装锚点认领复用
    const entries = await listArtifactNames(artifactDir);
    for (const card of cards) {
      if (isAborted?.()) break;
      const character = next.characters[card.id];
      if (!character?.threeViewPath) continue;
      const pending = pendingFor(card);
      if (!pending.length) continue;
      // #1519：先认领已落盘的锚点（上一次整单未落盘时留下的付费产物），只对真缺的发请求
      const claimed: Record<string, VisualBibleCostumeSheet> = {};
      const missing: CharacterCostume[] = [];
      for (const ct of pending) {
        const orphan = pickLatestRevisionedArtifact(entries, canonicalCostumeSheetPath(card.id, ct.id));
        if (orphan) {
          claimed[ct.id] = {
            threeViewPath: orphan,
            prompt: normalizeStyleDescription(ct.prompt || ""),
            revision: 1,
            approved: false,
          };
        } else {
          missing.push(ct);
        }
      }
      if (Object.keys(claimed).length) {
        adopted += Object.keys(claimed).length;
        logger.info("visualBible", `认领已有换装锚点 ${Object.keys(claimed).length} 张：${card.name || card.id}（免生成，请确认画风与本次一致）`, {
          characterId: card.id,
          costumes: Object.keys(claimed),
        });
      }
      const sheets = missing.length
        ? await generateCostumeSheets(
          imageCfg,
          { ...card, costumes: missing },
          character.threeViewPath,
          next.styleDescription,
          { role: "style", ...styleReference, sourcePath: styleReferencePath },
          artifactDir,
          artifactRevision,
          dependencies,
          onImage,
        )
        : {};
      const merged = { ...claimed, ...sheets };
      const keys = Object.keys(merged);
      if (keys.length) {
        character.costumeSheets = { ...(character.costumeSheets ?? {}), ...merged };
        created += Object.keys(sheets).length;
      }
      failed += missing.filter((ct) => !sheets[ct.id]).length;
    }
    return { bible: next, cards };
  });

  return { created, adopted, failed };
}

export async function updateStyleDescription(
  outputDir: string,
  bible: ProjectVisualBible,
  description: string,
  currentFingerprint?: string,
): Promise<ProjectVisualBible> {
  const normalized = requireNonEmptyStyle(description, "Style edit");
  await mutateAndPublishVisualBible(outputDir, async () => {
    const next = cloneVisualBible(bible);
    markGlobalBibleChanged(next);
    next.styleDescription = normalized;
    if (currentFingerprint) next.inputFingerprint = currentFingerprint;
    return { bible: next, afterPublish: () => invalidateGlobalCaches(outputDir) };
  }, bible);
  return bible;
}

export async function rewriteStyleDescription(
  outputDir: string,
  bible: ProjectVisualBible,
  request: StyleRewriteRequest,
): Promise<string> {
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  let rewrittenStyle = "";
  await mutateAndPublishVisualBible(outputDir, async () => {
    const rewritten = await dependencies.chatText(
      request.llmCfg,
      "You rewrite visual-development prompts. Preserve concrete visual traits and do not add plot or characters.",
      `CURRENT STYLE\n${bible.styleDescription}\n\nREVISION REQUEST\n${request.instruction ?? "Make this style prompt concise and production-ready."}\n\nReturn one concise English image-generation prompt suffix, maximum 80 words, with no heading or explanation.`,
      { maxTokens: 800, temperature: 0.2 },
    );
    rewrittenStyle = requireNonEmptyStyle(rewritten, "Style rewrite");
    const next = cloneVisualBible(bible);
    markGlobalBibleChanged(next);
    next.styleDescription = rewrittenStyle;
    if (request.currentFingerprint) next.inputFingerprint = request.currentFingerprint;
    return { bible: next, afterPublish: () => invalidateGlobalCaches(outputDir) };
  }, bible);
  return rewrittenStyle;
}

export async function regenerateStyleSample(
  outputDir: string,
  bible: ProjectVisualBible,
  imageCfg: ApiConfig,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
): Promise<string> {
  const published = await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    if (bible.styleSource !== "novel_analysis") throw new Error("Uploaded style references cannot be regenerated as samples");
    const generated = await generateImageWithModerationRetry(
      imageCfg,
      `${bible.styleDescription}. Environment-only visual style sample, no people, no characters, no faces, no text, coherent palette and lighting.`,
      { size: "1024x576" },
      dependencies,
    );
    const next = cloneVisualBible(bible);
    markGlobalBibleChanged(next);
    next.styleReferencePath = revisionedArtifactPath("style-sample.png", artifactRevision);
    await writeGeneratedImage(visualBibleArtifactPath(artifactDir, next.styleReferencePath), generated);
    return { bible: next, afterPublish: () => invalidateGlobalCaches(outputDir) };
  }, bible);
  return visualBiblePath(outputDir, published.styleReferencePath);
}

/** 单独重生成某一套服装的三视图锚点：以默认装三视图为身份参考，覆盖现有版本并打回待确认 */
export async function regenerateCostumeSheet(
  outputDir: string,
  bible: ProjectVisualBible,
  request: CharacterSheetRegenerationRequest & { costumeId: string },
): Promise<string> {
  const { character: characterCard, imageCfg, costumeId } = request;
  const characterId = characterCard.id;
  const costume = characterCard.costumes?.find((ct) => ct.id === costumeId);
  if (!costume) throw new Error(`Character ${characterId} has no costume "${costumeId}"`);
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  const invalidationCharacter = characterWithHistoricalActions(bible, characterCard);
  const published = await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const storedCharacter = bible.characters[characterId];
    if (!storedCharacter) throw new Error(`Character ${characterId} is missing from visual bible`);
    const baseSheetPath = storedCharacter.threeViewPath;
    const baseSheet = await readReferenceFile(visualBibleArtifactPath(artifactDir, baseSheetPath), `Base three-view for ${characterId}`);
    const styleReferencePath = visualBiblePath(outputDir, bible.styleReferencePath);
    const styleReference = await readReferenceFile(styleReferencePath, "Global style reference");
    const generated = await generateImageWithModerationRetry(
      imageCfg,
      characterThreeViewPrompt(normalizeStyleDescription(costume.prompt), bible.styleDescription),
      {
        references: [
          { role: "identity", ...baseSheet, sourcePath: visualBibleArtifactPath(artifactDir, baseSheetPath), required: true },
          { role: "style", ...styleReference, sourcePath: styleReferencePath, required: false },
        ],
        size: "1024x1024",
      },
      dependencies,
    );
    const next = cloneVisualBible(bible);
    const nextCharacter = next.characters[characterId];
    const sheets = { ...(nextCharacter.costumeSheets ?? {}) };
    const nextSheet = {
      threeViewPath: revisionedArtifactPath(canonicalCostumeSheetPath(characterId, costumeId), artifactRevision),
      prompt: normalizeStyleDescription(costume.prompt),
      revision: (sheets[costumeId]?.revision ?? 0) + 1,
      approved: false,
    };
    sheets[costumeId] = nextSheet;
    nextCharacter.costumeSheets = sheets;
    markCharacterBibleChanged(next, characterId);
    await writeGeneratedImage(visualBibleArtifactPath(artifactDir, nextSheet.threeViewPath), generated);
    // 1447：单套服装锚点只窄作废该服装的换装底图（invalidateCostumeSheetCaches），
    // 不再整角色 broad 清理。注：markCharacterBibleChanged 的角色级 pending 范围与
    // character.approved=false 语义保持不变（批准时粒度细化需改 types.pendingInvalidation
    // 结构 + 面板确认文案，禁区，转交）；本次只修「重生成即删全量缓存」的直接伤害。
    return { bible: next, cards: [characterCard], afterPublish: () => invalidateCostumeSheetCaches(outputDir, invalidationCharacter, costumeId) };
  }, bible);
  return visualBiblePath(outputDir, published.characters[characterId].costumeSheets?.[costumeId]?.threeViewPath ?? "");
}

export async function regenerateCharacterSheet(
  outputDir: string,
  bible: ProjectVisualBible,
  request: CharacterSheetRegenerationRequest,
): Promise<string> {
  const { character: characterCard, imageCfg } = request;
  const invalidationCharacter = characterWithHistoricalActions(bible, characterCard);
  validateCharacterAssetKeys(characterCardsFromVisualBible(bible, characterCard));
  const characterId = characterCard.id;
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  const published = await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const storedCharacter = bible.characters[characterId];
    // 自愈：卡片存在但视觉守门缺条目（多因重提换 id）→ 按当前卡片新建条目再生成，
    // 而不是直接抛 missing。卡片连绘画提示词都没有时才报错指引先修描述。
    let promptForGen = storedCharacter?.prompt;
    if (!storedCharacter) {
      const cardPrompt = normalizeStyleDescription(characterCard.threeViewPrompt || characterCard.imagePrompt);
      if (!cardPrompt) {
        throw new Error(t("Character {id} 在视觉守门中缺失，且卡片缺少绘画提示词：请先点「重新生成描述」或去卡片编辑补写 imagePrompt", { id: characterId }));
      }
      promptForGen = cardPrompt;
    }
    let identityReference: ImageReference | undefined;
    if (storedCharacter?.sourceReferencePath) {
      const referencePath = visualBiblePath(outputDir, storedCharacter.sourceReferencePath);
      const sourceReference = await readReferenceFile(referencePath, `Character reference for ${characterId}`);
      identityReference = {
        role: "identity",
        ...sourceReference,
        sourcePath: referencePath,
      };
    }
    const styleReferencePath = visualBiblePath(outputDir, bible.styleReferencePath);
    const styleReference = await readReferenceFile(styleReferencePath, "Global style reference");
    const generated = await generateImageWithModerationRetry(
      imageCfg,
      characterThreeViewPrompt(promptForGen!, bible.styleDescription),
      {
        references: [
          ...(identityReference ? [{ ...identityReference, required: true }] : []),
          {
            role: "style",
            ...styleReference,
            sourcePath: styleReferencePath,
            required: !identityReference,
          },
        ],
        size: "1024x1024",
      },
      dependencies,
    );
    const next = cloneVisualBible(bible);
    let nextCharacter = next.characters[characterId];
    if (!nextCharacter) {
      const actionIds = productionActionIds(characterCard);
      nextCharacter = next.characters[characterId] = {
        threeViewPath: "",
        prompt: promptForGen!,
        ...(actionIds.length ? { actionIds } : {}),
        approved: false,
        revision: 1,
        sourceRevision: 0,
        sheetSourceRevision: 0,
      };
    }
    markCharacterBibleChanged(next, characterId);
    nextCharacter.threeViewPath = revisionedArtifactPath(canonicalThreeViewPath(characterId), artifactRevision);
    nextCharacter.sheetSourceRevision = characterSourceRevision(nextCharacter);
    reconcileCacheBindingKeys(next);
    await writeGeneratedImage(visualBibleArtifactPath(artifactDir, nextCharacter.threeViewPath), generated);
    // 同步重生成每套服装的三视图锚点（以新默认装三视图为身份参考）
    const costumeSheets = await generateCostumeSheets(
      imageCfg,
      characterCard,
      nextCharacter.threeViewPath,
      bible.styleDescription,
      { role: "style", ...styleReference, sourcePath: styleReferencePath },
      artifactDir,
      artifactRevision,
      dependencies,
    );
    if (Object.keys(costumeSheets).length) nextCharacter.costumeSheets = costumeSheets;
    else delete nextCharacter.costumeSheets;
    return { bible: next, cards: [characterCard], afterPublish: () => invalidateCharacterCaches(outputDir, invalidationCharacter) };
  }, bible);
  return visualBiblePath(outputDir, published.characters[characterId].threeViewPath);
}

interface RegenerateAllSheetsRequest {
  characters: CharacterCard[];
  imageCfg: ApiConfig;
  /** 描述重写用的文本/视觉配置；不传则只重画三视图、不重写描述 */
  visionCfg?: ApiConfig;
  /** 并发数（默认取图像通道配置，通道默认 3） */
  concurrency?: number;
  onProgress?: (done: number, total: number, label: string) => void;
  dependencies?: VisualBibleServiceDependencies;
  /** 取消信号：返回 true 时不再调度后续角色（已完成的按既有语义持久化保留） */
  isAborted?: () => boolean;
}

interface RegenerateAllSheetsResult {
  /** 成功的角色 id */
  ok: string[];
  /** 失败的角色（单字符失败只记不抛，不中断其余） */
  failed: { id: string; name: string; reason: string }[];
  /** 描述重写后的卡片（含未重写的原卡），调用方同步内存卡片 */
  updatedCards: CharacterCard[];
}

/** 小规模 worker 池 */
async function runWithLimit<T>(items: T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  const queue = items.map((item, index) => ({ item, index }));
  const runners = Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      await worker(next.item, next.index);
    }
  });
  await Promise.all(runners);
}

/**
 * 全局重新生成（批量）：LLM 描述重写＋三视图重画。
 * 慢的 API 调用按并发并行，清单变更一次组装提交——mutate 整单覆盖写，
 * 逐个调 regenerateCharacterSheet 并行会互相覆盖丢更新，所以不能那样并行。
 * 与单字符语义一致：覆盖版本、打回待确认、下游人物图作废。
 */
export async function regenerateAllCharacterSheets(
  outputDir: string,
  bible: ProjectVisualBible,
  request: RegenerateAllSheetsRequest,
): Promise<RegenerateAllSheetsResult> {
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  const limit = Math.max(1, request.concurrency ?? concurrencyFor(request.imageCfg, "image"));
  // 先全量校验再花钱：与单字符一致，冲突直接抛
  for (const character of request.characters) {
    validateCharacterAssetKeys(characterCardsFromVisualBible(bible, character));
  }
  const styleReferencePath = visualBiblePath(outputDir, bible.styleReferencePath);
  const styleReference = await readReferenceFile(styleReferencePath, "Global style reference");

  interface SheetJob {
    character: CharacterCard;
    rewrote: boolean;
    imagePrompt: string;
    threeViewPrompt: string;
    promptForGen: string;
    generated: { dataB64: string; mime: string };
  }
  const succeeded: SheetJob[] = [];
  const failed: RegenerateAllSheetsResult["failed"] = [];
  let done = 0;
  await runWithLimit(request.characters, limit, async (characterCard) => {
    if (request.isAborted?.()) return;
    const label = characterCard.name || characterCard.id;
    try {
      // ① 描述重写（可选，与 regenerateCharacterDescription 同口径）
      let imagePrompt = characterCard.imagePrompt;
      let threeViewPrompt = characterCard.threeViewPrompt;
      let rewrote = false;
      if (request.visionCfg?.apiKey) {
        const rewritten = await regenerateCharacterDescription(request.visionCfg, characterCard, dependencies);
        imagePrompt = rewritten.imagePrompt;
        threeViewPrompt = rewritten.threeViewPrompt;
        rewrote = true;
      }
      // ② 三视图重画（与 regenerateCharacterSheet 同语义：视觉守门缺条目按卡片自愈）
      const storedCharacter = bible.characters[characterCard.id];
      let promptForGen = rewrote ? threeViewPrompt : storedCharacter?.prompt;
      if (!promptForGen) {
        const cardPrompt = normalizeStyleDescription(threeViewPrompt || imagePrompt || "");
        if (!cardPrompt) {
          throw new Error(t("Character {id} 在视觉守门中缺失，且卡片缺少绘画提示词：请先点「重新生成描述」或去卡片编辑补写 imagePrompt", { id: characterCard.id }));
        }
        promptForGen = cardPrompt;
      }
      let identityReference: ImageReference | undefined;
      if (storedCharacter?.sourceReferencePath) {
        const referencePath = visualBiblePath(outputDir, storedCharacter.sourceReferencePath);
        const sourceReference = await readReferenceFile(referencePath, `Character reference for ${characterCard.id}`);
        identityReference = { role: "identity", ...sourceReference, sourcePath: referencePath };
      }
      const generated = await generateImageWithModerationRetry(
        request.imageCfg,
        characterThreeViewPrompt(promptForGen, bible.styleDescription),
        {
          references: [
            ...(identityReference ? [{ ...identityReference, required: true }] : []),
            { role: "style", ...styleReference, sourcePath: styleReferencePath, required: !identityReference },
          ],
          size: "1024x1024",
        },
        dependencies,
      );
      succeeded.push({ character: characterCard, rewrote, imagePrompt: imagePrompt ?? "", threeViewPrompt: threeViewPrompt ?? "", promptForGen, generated });
    } catch (e) {
      failed.push({ id: characterCard.id, name: label, reason: errMsg(e).slice(0, 160) });
    } finally {
      done++;
      request.onProgress?.(done, request.characters.length, label);
    }
  });

  const byId = new Map(succeeded.map((s) => [s.character.id, s]));
  const updatedCards = request.characters.map((c) => {
    const s = byId.get(c.id);
    return s ? { ...c, imagePrompt: s.imagePrompt, threeViewPrompt: s.threeViewPrompt } : c;
  });
  // B80：逐角色隔离落盘——旧实现任一角色的 writeGeneratedImage/服装锚点抛错会让整次 mutate 失败，
  // 其余角色已写盘的新三视图不会进清单（整批丢弃）。现在单角色失败只记入 failed，
  // 成功者照常写进同一份清单（仍是一次提交，不丢并发更新）。
  const persistedIds = new Set<string>();
  const publishFailures: RegenerateAllSheetsResult["failed"] = [];
  if (succeeded.length) {
    await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
      const next = cloneVisualBible(bible);
      for (const s of succeeded) {
        const characterId = s.character.id;
        const created = !next.characters[characterId];
        let nextCharacter = next.characters[characterId];
        try {
          if (!nextCharacter) {
            const actionIds = productionActionIds(s.character);
            nextCharacter = next.characters[characterId] = {
              threeViewPath: "",
              prompt: s.promptForGen,
              ...(actionIds.length ? { actionIds } : {}),
              approved: false,
              revision: 1,
              sourceRevision: 0,
              sheetSourceRevision: 0,
            };
          } else if (s.rewrote && s.imagePrompt) {
            // persist 同语义：描述重写后 prompt 取新 imagePrompt；没重写保持视觉守门原值
            nextCharacter.prompt = s.imagePrompt;
          }
          const threeViewPath = revisionedArtifactPath(canonicalThreeViewPath(characterId), artifactRevision);
          // 先落盘再改清单：写失败时条目保持旧成品，不能指向不存在的文件
          await writeGeneratedImage(visualBibleArtifactPath(artifactDir, threeViewPath), s.generated);
          // 打回待确认＋修订号＋1（mark 内处理）
          markCharacterBibleChanged(next, characterId);
          nextCharacter.threeViewPath = threeViewPath;
          nextCharacter.sheetSourceRevision = characterSourceRevision(nextCharacter);
          // 服装锚点同步重建（与单角色 regenerateCharacterSheet 同语义）：
          // 以新默认装三视图为身份参考逐套重画，单套失败回退用默认装三视图；
          // 卡片已无服装时删掉过期锚点，避免旧服装图残留导致面板新旧底色混杂。
          const costumeSheets = await generateCostumeSheets(
            request.imageCfg,
            s.character,
            nextCharacter.threeViewPath,
            bible.styleDescription,
            { role: "style", ...styleReference, sourcePath: styleReferencePath },
            artifactDir,
            artifactRevision,
            dependencies,
          );
          if (Object.keys(costumeSheets).length) nextCharacter.costumeSheets = costumeSheets;
          else delete nextCharacter.costumeSheets;
          persistedIds.add(characterId);
        } catch (e) {
          // 新建条目但没落盘成功：删除占位，避免清单出现指向空路径的非法条目
          if (created) delete next.characters[characterId];
          publishFailures.push({
            id: characterId,
            name: s.character.name || characterId,
            reason: `三视图落盘失败：${errMsg(e).slice(0, 160)}`,
          });
        }
      }
      reconcileCacheBindingKeys(next);
      const persistedInvalidations = succeeded
        .filter((s) => persistedIds.has(s.character.id))
        .map((s) => characterWithHistoricalActions(bible, s.character));
      return {
        bible: next,
        cards: updatedCards,
        afterPublish: async () => {
          for (const c of persistedInvalidations) await invalidateCharacterCaches(outputDir, c);
        },
      };
    }, bible);
  }
  for (const f of publishFailures) failed.push(f);
  return { ok: [...persistedIds], failed, updatedCards };
}

interface BibleCharacterSyncRequest {
  characters: CharacterCard[];
  /** 缺失条目补建三视图时需要（调图像 API）；仅移除多余条目时可不传 */
  imageCfg?: ApiConfig;
  characterReferences?: Record<string, VisualBibleImageInput>;
  onProgress?: (done: number, total: number, label: string) => void;
  dependencies?: VisualBibleServiceDependencies;
  /** 取消信号：返回 true 时不再补建后续缺失条目（已建条目保留） */
  isAborted?: () => boolean;
}

interface BibleCharacterSyncResult {
  /** 新建条目的角色 id */
  added: string[];
  /** 复用孤儿三视图文件建条目的角色 id（免一次图像生成，需人工确认） */
  adopted: string[];
  /** 移除的多余条目 id（卡片里已没有，多因重提换 id） */
  removed: string[];
  /** 未能补建的角色（卡片缺绘画提示词等，不调用图像 API，直接给修复指引） */
  failed: { id: string; name: string; reason: string }[];
}

/** 找同 id 的孤儿三视图文件（条目丢了但图还在，如北川丽音）：取最新 rev 版。
 * 复用前需人工确认（accept 流程），故只认领文件、不认领 approved 状态。 */
async function listArtifactNames(artifactDir: string): Promise<{ name: string; isDir: boolean }[]> {
  try {
    return await tauri.listDir(artifactDir);
  } catch {
    return [];
  }
}

/** 纯匹配：在已列出的产物名里，取 canonical 对应的最新 rev 文件（rev 是 base36 时间戳，字典序即时间序）。 */
function pickLatestRevisionedArtifact(
  entries: { name: string; isDir: boolean }[],
  canonical: string,
): string | null {
  const dot = canonical.lastIndexOf(".");
  const stem = dot >= 0 ? canonical.slice(0, dot) : canonical;
  const ext = dot >= 0 ? canonical.slice(dot) : ".png";
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escapeRe(stem)}\\.rev-([A-Za-z0-9-]+)${escapeRe(ext)}$`);
  const hits = entries
    .filter((e) => !e.isDir && re.test(e.name))
    .map((e) => e.name)
    .sort();
  return hits.length ? hits[hits.length - 1] : null;
}

async function findOrphanThreeViewSheet(artifactDir: string, characterId: string): Promise<string | null> {
  return pickLatestRevisionedArtifact(await listArtifactNames(artifactDir), canonicalThreeViewPath(characterId));
}

/**
 * 视觉守门×卡片同步：按当前卡片补建缺失的三视图条目，移除卡片里已没有的多余条目。
 * 根因：重跑提取后角色 id 变化（AI 现场给 id），旧视觉守门条目按老 id 存，全员 missing、
 * 三视图未生成、提示词暂无。同步只增删条目，不动风格与已确认项；
 * 被移除 id 的旧人物图孤儿请用素材页「清理无效素材」收尾。
 */
export async function syncBibleCharactersWithCards(
  outputDir: string,
  bible: ProjectVisualBible,
  request: BibleCharacterSyncRequest,
): Promise<BibleCharacterSyncResult> {
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  const cardIds = new Set(request.characters.map((c) => c.id));
  const missing = request.characters.filter((c) => !bible.characters[c.id]);
  const removed = Object.keys(bible.characters).filter((id) => !cardIds.has(id));
  const failed: BibleCharacterSyncResult["failed"] = [];
  const added: string[] = [];
  const adopted: string[] = [];
  if (missing.length === 0 && removed.length === 0) return { added, adopted, removed, failed };
  if (missing.length > 0 && !request.imageCfg?.apiKey) {
    throw new Error("同步需要配置图像生成 API（为缺失角色生成三视图）");
  }
  validateCharacterAssetKeys(request.characters);
  const styleReferencePath = visualBiblePath(outputDir, bible.styleReferencePath);
  const styleReference = await readReferenceFile(styleReferencePath, "Global style reference");
  await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const next = cloneVisualBible(bible);
    for (const id of removed) delete next.characters[id];
    let done = 0;
    for (const card of missing) {
      if (request.isAborted?.()) break;
      const label = `${card.name || card.id}`;
      try {
        const prompt = normalizeStyleDescription(card.threeViewPrompt || card.imagePrompt);
        if (!prompt) {
          failed.push({
            id: card.id,
            name: label,
            reason: t("卡片缺少绘画提示词（imagePrompt/threeViewPrompt 均为空），请先点该角色「重新生成描述」或去卡片编辑补写"),
          });
          continue;
        }
        // 孤儿认领：同 id 三视图文件还在（条目丢了），直接建条目指过去，免一次生成；照样待确认
        const orphan = await findOrphanThreeViewSheet(artifactDir, card.id);
        const actionIds = productionActionIds(card);
        if (orphan) {
          next.characters[card.id] = {
            threeViewPath: orphan,
            prompt,
            ...(actionIds.length ? { actionIds } : {}),
            approved: false,
            revision: 1,
            sourceRevision: 0,
            sheetSourceRevision: 0,
          };
          markCharacterBibleChanged(next, card.id);
          // 孤儿认领同样补建服装锚点（以认领的三视图为身份参考），否则该角色换装无锚点可用
          const adoptedCostumes = await generateCostumeSheets(
            request.imageCfg!,
            card,
            orphan,
            bible.styleDescription,
            { role: "style", ...styleReference, sourcePath: styleReferencePath },
            artifactDir,
            artifactRevision,
            dependencies,
          );
          if (Object.keys(adoptedCostumes).length) next.characters[card.id].costumeSheets = adoptedCostumes;
          adopted.push(card.id);
          continue;
        }
        const refInput = { outputDir, characterReferences: request.characterReferences } as CreateVisualBibleDraftInput;
        const reference = await resolveCharacterReference(refInput, card, artifactDir, artifactRevision);
        const generated = await generateImageWithModerationRetry(
          // 缺失循环只在 missing 非空时执行，前置守卫已保证此时 imageCfg 存在
          request.imageCfg!,
          characterThreeViewPrompt(prompt, bible.styleDescription),
          {
            references: [
              ...(reference.dataB64
                ? [{ role: "identity" as const, dataB64: reference.dataB64, mime: reference.mime ?? "image/png", sourcePath: reference.relativePath!, required: true }]
                : []),
              { role: "style", ...styleReference, sourcePath: styleReferencePath, required: !reference.dataB64 },
            ],
            size: "1024x1024",
          },
          dependencies,
        );
        const threeViewPath = revisionedArtifactPath(canonicalThreeViewPath(card.id), artifactRevision);
        await writeGeneratedImage(visualBibleArtifactPath(artifactDir, threeViewPath), generated);
        // 新补建角色同样生成每套服装的三视图锚点（与创建草稿同语义），否则换装立绘无锚点可引
        const addedCostumes = await generateCostumeSheets(
          // 缺失循环只在 missing 非空时执行，前置守卫已保证此时 imageCfg 存在
          request.imageCfg!,
          card,
          threeViewPath,
          bible.styleDescription,
          { role: "style", ...styleReference, sourcePath: styleReferencePath },
          artifactDir,
          artifactRevision,
          dependencies,
        );
        const sourceRevision = reference.relativePath ? 1 : 0;
        next.characters[card.id] = {
          ...(reference.relativePath ? { sourceReferencePath: reference.relativePath } : {}),
          threeViewPath,
          prompt,
          ...(actionIds.length ? { actionIds } : {}),
          ...(Object.keys(addedCostumes).length ? { costumeSheets: addedCostumes } : {}),
          approved: false,
          revision: 1,
          sourceRevision,
          sheetSourceRevision: sourceRevision,
        };
        markCharacterBibleChanged(next, card.id);
        added.push(card.id);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        failed.push({ id: card.id, name: label, reason: `三视图生成失败：${message.slice(0, 160)}` });
      } finally {
        done++;
        request.onProgress?.(done, missing.length, label);
      }
    }
    // pendingInvalidation.characterIds 必须仍存在于 characters（isPendingInvalidation 会校验），
    // 否则移除条目后整个 manifest 发布会抛 "invalid pending invalidation scope" 使同步整体失败
    if (next.pendingInvalidation?.scope === "characters" && removed.length) {
      const removedSet = new Set(removed);
      const keptIds = next.pendingInvalidation.characterIds.filter((id) => !removedSet.has(id) && !!next.characters[id]);
      if (keptIds.length) next.pendingInvalidation = { scope: "characters", characterIds: keptIds };
      else delete next.pendingInvalidation;
    }
    reconcileCacheBindingKeys(next);
    return { bible: next, cards: request.characters };
  }, bible);
  return { added, adopted, removed, failed };
}

/**
 * 确保视觉守门有该角色条目（无图建条目）：全局重建等流程需要先有条目才能 persist 描述。
 * 已有条目直接返回，不覆盖；新建条目 prompt 取给定值或卡片当前值（卡片也没有则抛错指引先修描述），
 * approved=false，修订号 1；只对齐缓存绑定 key 集，不发图像请求。
 */
export async function ensureBibleCharacterEntry(
  outputDir: string,
  bible: ProjectVisualBible,
  characterCard: CharacterCard,
  prompt?: string,
): Promise<void> {
  if (bible.characters[characterCard.id]) return;
  const finalPrompt = normalizeStyleDescription(prompt ?? characterCard.threeViewPrompt ?? characterCard.imagePrompt ?? "");
  if (!finalPrompt) {
    throw new Error(t("Character {id} 缺少绘画提示词：请先点「重新生成描述」或去卡片编辑补写 imagePrompt", { id: characterCard.id }));
  }
  const actionIds = productionActionIds(characterCard);
  await mutateAndPublishVisualBible(outputDir, async () => {
    const next = cloneVisualBible(bible);
    // threeViewPath 先占 canonical 位（格式校验通过、文件尚不存在；批准/确认时有文件存在性校验拦着，
    // 全局重建紧接着就会生成真正的 rev 文件并替换它）
    next.characters[characterCard.id] = {
      threeViewPath: canonicalThreeViewPath(characterCard.id),
      prompt: finalPrompt,
      ...(actionIds.length ? { actionIds } : {}),
      approved: false,
      revision: 1,
      sourceRevision: 0,
      sheetSourceRevision: 0,
    };
    if (next.cacheBinding) next.cacheBinding.characterRevisions[characterCard.id] = 1;
    return { bible: next, cards: [characterCard] };
  }, bible);
}

export async function acceptCharacterSheet(
  outputDir: string,
  bible: ProjectVisualBible,
  characterId: string,
): Promise<ProjectVisualBible> {
  await mutateAndPublishVisualBible(outputDir, async () => {
    const character = bible.characters[characterId];
    if (!character) throw new Error(`Character is missing from visual bible: ${characterId}`);
    const artifactError = await validateImageArtifact(outputDir, character.threeViewPath, `Character ${characterId} three-view`);
    if (artifactError) throw new Error(artifactError);
    if (characterSourceRevision(character) !== characterSheetSourceRevision(character)) {
      throw new Error(`Character three-view does not match the current source revision: ${characterId}`);
    }
    const next = cloneVisualBible(bible);
    next.characters[characterId].approved = true;
    return { bible: next };
  }, bible);
  return bible;
}

export async function replaceStyleReference(
  outputDir: string,
  bible: ProjectVisualBible,
  request: StyleReferenceReplacementRequest,
): Promise<ProjectVisualBible> {
  const dependencies = request.dependencies ?? DEFAULT_DEPENDENCIES;
  await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const styleDescription = await analyzeReferenceStyle(request.visionCfg, request.image, dependencies);
    const next = cloneVisualBible(bible);
    markGlobalBibleChanged(next);
    const relativePath = revisionedArtifactPath(
      canonicalStyleReferencePath(imageExtension(request.image)),
      artifactRevision,
    );
    await persistImageInput(artifactDir, relativePath, request.image);
    next.styleSource = "reference_image";
    next.styleReferencePath = relativePath;
    next.styleDescription = styleDescription;
    if (request.currentFingerprint) next.inputFingerprint = request.currentFingerprint;
    return { bible: next, afterPublish: () => invalidateGlobalCaches(outputDir) };
  }, bible);
  return bible;
}

export async function replaceCharacterReference(
  outputDir: string,
  bible: ProjectVisualBible,
  characterCard: CharacterCard,
  image: VisualBibleImageInput,
): Promise<ProjectVisualBible> {
  const characterId = characterCard.id;
  const invalidationCharacter = characterWithHistoricalActions(bible, characterCard);
  validateCharacterAssetKeys(characterCardsFromVisualBible(bible, characterCard));
  await mutateAndPublishVisualBible(outputDir, async (artifactDir, artifactRevision) => {
    const storedCharacter = bible.characters[characterId];
    if (!storedCharacter) throw new Error(`Character is missing from visual bible: ${characterId}`);
    const next = cloneVisualBible(bible);
    const nextCharacter = next.characters[characterId];
    markCharacterBibleChanged(next, characterId);
    const relativePath = revisionedArtifactPath(
      canonicalCharacterReferencePath(characterId, imageExtension(image)),
      artifactRevision,
    );
    await persistImageInput(artifactDir, relativePath, image);
    nextCharacter.sourceReferencePath = relativePath;
    nextCharacter.sourceRevision = characterSourceRevision(storedCharacter) + 1;
    nextCharacter.sheetSourceRevision = characterSheetSourceRevision(storedCharacter);
    const updatedCard = { ...characterCard, referenceImagePath: relativePath };
    delete updatedCard.referenceImage;
    return { bible: next, cards: [updatedCard], afterPublish: () => invalidateCharacterCaches(outputDir, invalidationCharacter) };
  }, bible);
  characterCard.referenceImagePath = bible.characters[characterId].sourceReferencePath;
  delete characterCard.referenceImage;
  return bible;
}

async function clearCharacterReference(outputDir: string, bible: ProjectVisualBible, card: CharacterCard): Promise<void> {
  await mutateAndPublishVisualBible(outputDir, async () => {
    const next = cloneVisualBible(bible);
    const character = next.characters[card.id];
    delete character.sourceReferencePath;
    character.sourceRevision = characterSourceRevision(bible.characters[card.id]) + 1;
    markCharacterBibleChanged(next, card.id);
    const clearedCard = { ...card, referenceImagePath: undefined };
    delete clearedCard.referenceImage;
    return { bible: next, cards: [clearedCard], afterPublish: () => invalidateCharacterCaches(outputDir, card) };
  }, bible);
  delete card.referenceImage;
  delete card.referenceImagePath;
}

async function syncEditedCharacterReference(outputDir: string, bible: ProjectVisualBible, card: CharacterCard): Promise<void> {
  const stored = bible.characters[card.id];
  if (!stored) return;
  if (!card.referenceImage && !card.referenceImagePath) {
    await clearCharacterReference(outputDir, bible, card);
    return;
  }
  const image = card.referenceImage ? parseLegacyImage(card.referenceImage)
    : await readReferenceFile(visualBiblePath(outputDir, card.referenceImagePath!), `Character reference for ${card.id}`);
  const oldImage = stored.sourceReferencePath
    ? await tauri.readFileBase64(visualBiblePath(outputDir, stored.sourceReferencePath)).catch(() => undefined)
    : undefined;
  if (oldImage?.replace(/\s+/g, "") === image.dataB64) {
    card.referenceImagePath = stored.sourceReferencePath;
    delete card.referenceImage;
  } else {
    await replaceCharacterReference(outputDir, bible, card, image);
  }
}

/** Publish uploaded identities before saving card pointers, preserving previous source artifacts. */
export async function syncEditedCharacterReferences(
  outputDir: string, previous: CharacterCard[], cards: CharacterCard[],
): Promise<void> {
  const previousById = new Map(previous.map((card) => [card.id, card]));
  const changed = cards.filter((card) => {
    const old = previousById.get(card.id);
    return old && (old.referenceImage !== card.referenceImage || old.referenceImagePath !== card.referenceImagePath);
  });
  if (!changed.length) return;
  const { visualBible } = await loadVisualBible(outputDir);
  if (!visualBible) return;
  for (const card of changed) await syncEditedCharacterReference(outputDir, visualBible, card);
}

/**
 * 用 LLM 重新生成角色描述（imagePrompt + threeViewPrompt），强制绿幕背景。
 * 解决问题：之前 LLM 提取时把背景写死成 `plain solid <色> background`，与绿幕后缀冲突，
 * 导致 AI 按旧色画底色。重新生成会强制把背景统一为纯绿幕（pure #00FF00 green）。
 *
 * 纯函数：仅调 LLM，不写盘。返回 { imagePrompt, threeViewPrompt }，由调用方决定持久化。
 */
export async function regenerateCharacterDescription(
  cfg: ApiConfig,
  character: CharacterCard,
  dependencies: VisualBibleServiceDependencies = DEFAULT_DEPENDENCIES,
): Promise<{ imagePrompt: string; threeViewPrompt: string }> {
  const systemPrompt = `你是角色设定师。请基于给定的角色设定（外貌/服装/性格），重新生成两段严格的英文 AI 绘图 prompt。

严格要求：
1. 必须输出严格的 JSON，不要 markdown 代码块，不要任何其他文字
2. 不要在 imagePrompt / threeViewPrompt 中写任何背景/底色/场地/环境描述（背景由系统统一附加纯绿幕 chroma key green，prompt 里写了反而会造成底色冲突）
3. 描述该角色的发型/瞳色/服装/体型/气质，不要凭空添加小说里没有的元素
4. 全身可见（full body visible），自然放松站姿、双臂自然下垂、不设计任何手势动作，动漫风格

输出 JSON 字段：
{
  "imagePrompt": "立绘的完整英文 prompt（只描述人物外观/服装/姿态，不写背景）",
  "threeViewPrompt": "三视图的完整英文 prompt（同一角色、站姿自然、表情平静、全身可见，不写背景）"
}`;

  const userPrompt = `ROLE NAME
${character.name || character.id}

APPEARANCE
${character.appearance || "(none)"}

CLOTHING
${character.clothing || "(none)"}

PERSONALITY
${character.personality || "(none)"}

CURRENT imagePrompt (raw, may contain old background colors)
${character.imagePrompt || "(none)"}

请基于以上信息重新生成严格的 JSON imagePrompt 和 threeViewPrompt：`;

  const reply = await dependencies.chatText(
    cfg,
    systemPrompt,
    userPrompt,
    // json 模式让模型直接返回纯 JSON（中转不一定遵守，解析侧另有括号平衡兜底）
    { maxTokens: 1400, temperature: 0.2, json: true },
  );

  let data: { imagePrompt?: string; threeViewPrompt?: string };
  try {
    data = extractJson(reply) as { imagePrompt?: string; threeViewPrompt?: string };
  } catch (e) {
    throw new Error(`角色描述重新生成失败：返回内容不是合法 JSON（${errMsg(e)}）`);
  }

  const newImagePrompt = stripBackground(data.imagePrompt || "").trim();
  const newThreeViewPrompt = stripBackground(data.threeViewPrompt || "").trim();
  if (!newImagePrompt || !newThreeViewPrompt) {
    throw new Error("角色描述重新生成失败：LLM 返回内容缺少 imagePrompt / threeViewPrompt");
  }
  return { imagePrompt: newImagePrompt, threeViewPrompt: newThreeViewPrompt };
}

/**
 * 1407 纯函数：把视觉守门变更后的角色 prompt 合并回磁盘卡片。
 * 合并绘画提示词与已发布的参考图路径：未知 id 跳过、其余字段原样保留，
 * 避免把用户在卡片页的手改（姓名/音色/服装名等）覆盖掉。
 */
export function mergeUpdatedCardsIntoStored(
  storedCharacters: CharacterCard[],
  updated: CharacterCard[],
): { characters: CharacterCard[]; changedIds: string[] } {
  const byId = new Map(updated.map((c) => [c.id, c]));
  const changedIds: string[] = [];
  const characters = storedCharacters.map((stored) => {
    const next = byId.get(stored.id);
    if (!next) return stored;
    const imagePrompt = next.imagePrompt ?? stored.imagePrompt;
    const threeViewPrompt = next.threeViewPrompt ?? stored.threeViewPrompt;
    const syncReference = Object.prototype.hasOwnProperty.call(next, "referenceImagePath");
    const referenceChanged = syncReference
      && (stored.referenceImagePath !== next.referenceImagePath || stored.referenceImage !== undefined);
    if (imagePrompt === stored.imagePrompt && threeViewPrompt === stored.threeViewPrompt && !referenceChanged) return stored;
    changedIds.push(stored.id);
    const merged = { ...stored, imagePrompt, threeViewPrompt };
    if (syncReference) {
      merged.referenceImagePath = next.referenceImagePath;
      delete merged.referenceImage;
    }
    return merged;
  });
  return { characters, changedIds };
}

/**
 * 1407：publish 管线内同步 cards.json。
 * persist/全局重生成此前只写 visual-bible.json 清单 + 内存，主管线与重启恢复
 * 读的是 .novel2vn/cards.json——新 prompt 对出图零效果、重启后回退。
 * mutation.cards 自带更新后的卡片，这里读回磁盘双文件（cards.json/cards_demo.json，
 * demo/正式隔离，哪个存在合哪个）按 id 合并新 prompt 后写回，顶层 _novelFp 等字段保留。
 * 失败只记 warn 不抛：清单此时已落盘，不能因卡片同步失败把整单判失败。
 */
async function syncMutationCardsToDisk(outputDir: string, cards: CharacterCard[]): Promise<void> {
  if (!cards.length) return;
  const metaDir = `${normalizePath(outputDir).replace(/\/$/, "")}/.novel2vn`;
  for (const file of ["cards.json", "cards_demo.json"]) {
    const path = `${metaDir}/${file}`;
    let raw: string;
    try {
      raw = (await tauri.readTextFile(path)).text;
    } catch {
      continue;
    }
    let parsed: (ExtractionResult & { _novelFp?: string }) | null = null;
    try {
      parsed = JSON.parse(raw) as ExtractionResult & { _novelFp?: string };
    } catch {
      logger.warn("visualBible", `卡片同步跳过损坏文件：${file}`, { outputDir });
      continue;
    }
    if (!parsed || !Array.isArray(parsed.characters)) continue;
    const { characters, changedIds } = mergeUpdatedCardsIntoStored(parsed.characters, cards);
    if (!changedIds.length) continue;
    try {
      await tauri.writeTextFile(path, JSON.stringify({ ...parsed, characters }, null, 2));
    } catch (e) {
      logger.warn("visualBible", `卡片同步写盘失败：${file}（${errMsg(e).slice(0, 120)}），内存与清单为新值，重启后可能回退`, { outputDir });
    }
  }
}

/**
 * 把重新生成的角色描述持久化到 visual bible + 同步卡片 + 失效缓存。
 * 必须在 regenerateCharacterDescription 拿到 imagePrompt/threeViewPrompt 之后调用。
 * 返回更新后的（bible, card）供调用方同步更新 projectState.lastResult.cards。
 */
export async function persistRegeneratedCharacterDescription(
  outputDir: string,
  bible: ProjectVisualBible,
  characterId: string,
  characterCard: CharacterCard,
  imagePrompt: string,
  threeViewPrompt: string,
): Promise<{ bible: ProjectVisualBible; card: CharacterCard }> {
  const storedCharacter = bible.characters[characterId];
  if (!storedCharacter) throw new Error(`Character is missing from visual bible: ${characterId}`);
  const invalidationCharacter = characterWithHistoricalActions(bible, characterCard);
  const updatedCard: CharacterCard = { ...characterCard, imagePrompt, threeViewPrompt };
  const published = await mutateAndPublishVisualBible(outputDir, async () => {
    const next = cloneVisualBible(bible);
    const nextCharacter = next.characters[characterId];
    markCharacterBibleChanged(next, characterId);
    nextCharacter.prompt = imagePrompt;
    nextCharacter.approved = false;
    return {
      bible: next,
      cards: [updatedCard],
      afterPublish: () => invalidateCharacterCaches(outputDir, invalidationCharacter),
    };
  }, bible);
  return { bible: published, card: updatedCard };
}

function normalizeImageExtension(imageTypeOrPath: string): string {
  const raw = imageTypeOrPath.trim().toLowerCase();
  const extension = raw.startsWith("image/")
    ? raw.includes("jpeg") ? ".jpg" : raw.includes("webp") ? ".webp" : ".png"
    : raw.startsWith(".") ? raw : extname(raw) || `.${raw}`;
  return [".png", ".jpg", ".jpeg", ".webp"].includes(extension) ? extension.replace(".jpeg", ".jpg") : ".png";
}

function normalizeImageMime(rawMime: string): string {
  const mime = rawMime.trim().toLowerCase();
  if (mime === "image/jpg") return "image/jpeg";
  if (!["image/png", "image/jpeg", "image/webp"].includes(mime)) throw new Error(`Unsupported image MIME type: ${rawMime}`);
  return mime;
}

function isProjectLocalPath(candidatePath: unknown): candidatePath is string {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return false;
  const path = normalizePath(candidatePath.trim());
  return !path.startsWith("data:") && !path.includes("..") && !/^[A-Za-z]:\//.test(path) && !path.startsWith("/");
}

function isVisualBibleCharacter(rawCharacter: unknown): rawCharacter is VisualBibleCharacter {
  if (!rawCharacter || typeof rawCharacter !== "object") return false;
  const candidate = rawCharacter as Partial<VisualBibleCharacter>;
  return isProjectLocalPath(candidate.threeViewPath)
    && typeof candidate.prompt === "string"
    && typeof candidate.approved === "boolean"
    && Number.isInteger(candidate.revision) && candidate.revision! >= 0
    && (candidate.actionIds === undefined || (
      Array.isArray(candidate.actionIds)
      && candidate.actionIds.every((actionId) => typeof actionId === "string")
    ))
    && (candidate.sourceRevision === undefined || (Number.isInteger(candidate.sourceRevision) && candidate.sourceRevision >= 0))
    && (candidate.sheetSourceRevision === undefined || (Number.isInteger(candidate.sheetSourceRevision) && candidate.sheetSourceRevision >= 0))
    && (candidate.sourceReferencePath === undefined || isProjectLocalPath(candidate.sourceReferencePath))
    && (candidate.costumeSheets === undefined || (
      typeof candidate.costumeSheets === "object"
      && !Array.isArray(candidate.costumeSheets)
      && Object.values(candidate.costumeSheets).every((sheetRaw) => {
        const sheet = sheetRaw as Partial<VisualBibleCostumeSheet> | undefined;
        return !!sheet
          && typeof sheet === "object"
          && isProjectLocalPath(sheet.threeViewPath ?? "")
          && typeof sheet.prompt === "string"
          && typeof sheet.approved === "boolean"
          && Number.isInteger(sheet.revision) && (sheet.revision ?? 0) >= 0;
      })
    ));
}

function characterSourceRevision(character: VisualBibleCharacter): number {
  return character.sourceRevision ?? (character.sourceReferencePath ? 1 : 0);
}

function characterSheetSourceRevision(character: VisualBibleCharacter): number {
  return character.sheetSourceRevision ?? characterSourceRevision(character);
}

function isCanonicalOrRevisionedPath(storedPath: string, canonicalPath: string): boolean {
  if (storedPath === canonicalPath) return true;
  const extension = extname(canonicalPath);
  const stem = canonicalPath.slice(0, -extension.length);
  return storedPath.startsWith(`${stem}.rev-`)
    && storedPath.endsWith(extension)
    && /^[A-Za-z0-9-]+$/.test(storedPath.slice(stem.length + 5, -extension.length));
}

function parseManifest(rawManifest: unknown): ProjectVisualBible {
  if (!rawManifest || typeof rawManifest !== "object") throw new Error("manifest root is not an object");
  const candidate = rawManifest as Partial<ProjectVisualBible>;
  if (candidate.version !== VISUAL_BIBLE_VERSION) throw new Error(`unsupported manifest version: ${String(candidate.version)}`);
  if (!(["draft", "approved", "stale"] as const).includes(candidate.status as never)) throw new Error("invalid status");
  if (!(["reference_image", "novel_analysis"] as const).includes(candidate.styleSource as never)) throw new Error("invalid style source");
  if (typeof candidate.styleDescription !== "string" || !isProjectLocalPath(candidate.styleReferencePath)) throw new Error("invalid style fields");
  if (typeof candidate.inputFingerprint !== "string" || !candidate.characters || typeof candidate.characters !== "object") {
    throw new Error("invalid fingerprint or characters");
  }
  const expectedStylePath = candidate.styleSource === "novel_analysis"
    ? isCanonicalOrRevisionedPath(candidate.styleReferencePath, "style-sample.png")
    : isCanonicalOrRevisionedPath(
      candidate.styleReferencePath,
      canonicalStyleReferencePath(extname(candidate.styleReferencePath)),
    );
  if (!expectedStylePath) throw new Error("non-canonical style reference path");
  const canonicalIds = new Set<string>();
  for (const [id, character] of Object.entries(candidate.characters)) {
    if (!id || !isVisualBibleCharacter(character)) throw new Error(`invalid character: ${id || "(empty)"}`);
    const canonicalId = sanitizeVisualBibleId(id);
    if (canonicalIds.has(canonicalId)) {
      throw new CharacterAssetKeyConflictError(`character IDs collide in canonical storage at "${canonicalId}": ${id}`);
    }
    canonicalIds.add(canonicalId);
    if (!isCanonicalOrRevisionedPath(character.threeViewPath, canonicalThreeViewPath(id))) {
      throw new Error(`non-canonical three-view path: ${id}`);
    }
    if (character.sourceReferencePath && !isCanonicalOrRevisionedPath(
      character.sourceReferencePath,
      canonicalCharacterReferencePath(id, extname(character.sourceReferencePath)),
    )) {
      throw new Error(`non-canonical character reference path: ${id}`);
    }
    for (const [costumeId, sheet] of Object.entries(character.costumeSheets ?? {})) {
      if (!isCanonicalOrRevisionedPath(sheet.threeViewPath, canonicalCostumeSheetPath(id, costumeId))) {
        throw new Error(`non-canonical costume sheet path: ${id}/${costumeId}`);
      }
    }
  }
  if (!isPendingInvalidation(candidate.pendingInvalidation, candidate.characters)) {
    throw new Error("invalid pending invalidation scope");
  }
  if (!isCacheBinding(candidate.cacheBinding, candidate.characters)) throw new Error("invalid cache binding");
  if (!isVisualInputSignature(candidate.visualInputs)) throw new Error("invalid visual input signature");
  validateCharacterAssetKeys(characterCardsFromVisualBible(candidate as ProjectVisualBible));
  if (candidate.approvedAt !== undefined && typeof candidate.approvedAt !== "string") throw new Error("invalid approval timestamp");
  return candidate as ProjectVisualBible;
}

function manifestForSave(bible: ProjectVisualBible): ProjectVisualBible {
  return parseManifest({
    version: VISUAL_BIBLE_VERSION,
    status: bible.status,
    styleSource: bible.styleSource,
    styleDescription: normalizeStyleDescription(bible.styleDescription),
    styleReferencePath: bible.styleReferencePath,
    characters: Object.fromEntries(Object.entries(bible.characters).map(([id, character]) => [id, {
      ...(character.sourceReferencePath ? { sourceReferencePath: character.sourceReferencePath } : {}),
      threeViewPath: character.threeViewPath,
      prompt: character.prompt,
      ...(character.actionIds?.length ? { actionIds: [...character.actionIds] } : {}),
      ...(character.costumeSheets && Object.keys(character.costumeSheets).length
        ? { costumeSheets: Object.fromEntries(Object.entries(character.costumeSheets).map(([ctId, sheet]) => [ctId, {
            threeViewPath: sheet.threeViewPath,
            prompt: sheet.prompt,
            revision: sheet.revision,
            approved: sheet.approved,
          }])) }
        : {}),
      approved: character.approved,
      revision: character.revision,
      sourceRevision: characterSourceRevision(character),
      sheetSourceRevision: characterSheetSourceRevision(character),
    }])),
    inputFingerprint: bible.inputFingerprint,
    ...(bible.pendingInvalidation ? { pendingInvalidation: clonePendingInvalidation(bible.pendingInvalidation) } : {}),
    ...(bible.cacheBinding ? { cacheBinding: cloneCacheBinding(bible.cacheBinding) } : {}),
    ...(bible.visualInputs ? { visualInputs: cloneVisualInputSignature(bible.visualInputs) } : {}),
    ...(bible.approvedAt ? { approvedAt: bible.approvedAt } : {}),
  });
}

function isPendingInvalidation(
  pending: VisualBiblePendingInvalidation | undefined,
  characters: Record<string, VisualBibleCharacter>,
): boolean {
  if (pending === undefined) return true;
  if (pending.scope === "global") return true;
  return pending.scope === "characters"
    && Array.isArray(pending.characterIds)
    && pending.characterIds.length > 0
    && new Set(pending.characterIds).size === pending.characterIds.length
    && pending.characterIds.every((characterId) => typeof characterId === "string" && !!characters[characterId]);
}

function isCacheBinding(
  binding: VisualBibleCacheBinding | undefined,
  characters: Record<string, VisualBibleCharacter>,
): boolean {
  if (binding === undefined) return true;
  if (typeof binding.globalFingerprint !== "string" || !binding.globalFingerprint.trim()) return false;
  if (!binding.characterRevisions || typeof binding.characterRevisions !== "object") return false;
  const characterIds = Object.keys(characters);
  if (Object.keys(binding.characterRevisions).length !== characterIds.length) return false;
  return characterIds.every((characterId) => {
    const revision = binding.characterRevisions[characterId];
    return !!characters[characterId] && Number.isInteger(revision) && revision >= 0;
  });
}

function clonePendingInvalidation(pending: VisualBiblePendingInvalidation): VisualBiblePendingInvalidation {
  return pending.scope === "global"
    ? { scope: "global" }
    : { scope: "characters", characterIds: [...pending.characterIds] };
}

function cloneCacheBinding(binding: VisualBibleCacheBinding): VisualBibleCacheBinding {
  return {
    globalFingerprint: binding.globalFingerprint,
    characterRevisions: { ...binding.characterRevisions },
  };
}

function cloneVisualInputSignature(signature: VisualInputSignature): VisualInputSignature {
  return { style: signature.style, characters: { ...signature.characters } };
}

function isVisualInputSignature(signature: VisualInputSignature | undefined): boolean {
  if (signature === undefined) return true;
  if (!signature || typeof signature !== "object") return false;
  if (typeof signature.style !== "string" || !signature.style) return false;
  if (!signature.characters || typeof signature.characters !== "object" || Array.isArray(signature.characters)) return false;
  return Object.values(signature.characters).every((value) => typeof value === "string" && !!value);
}
async function readManifestAtPath(path: string): Promise<ProjectVisualBible | null> {
  try {
    const { text } = await tauri.readTextFile(path);
    return parseManifest(JSON.parse(text));
  } catch {
    return null;
  }
}

async function recoverVisualBibleStorage(outputDir: string): Promise<string[]> {
  const artifactDir = visualBibleDir(outputDir);
  return [
    ...await recoverDirectoryBackup(outputDir, artifactDir),
    ...await recoverManifestBackup(outputDir, artifactDir),
    ...await recoverTemporaryManifest(outputDir, artifactDir),
  ];
}

async function manifestAndArtifactsAreValid(manifestPath: string, artifactDir: string): Promise<boolean> {
  const manifest = await readManifestAtPath(manifestPath);
  return !!manifest && (await validateStoredArtifacts(artifactDir, manifest)).length === 0;
}

async function recoverDirectoryBackup(outputDir: string, artifactDir: string): Promise<string[]> {
  const directoryBackup = `${artifactDir}.replace-backup`;
  if (!(await tauri.pathExists(directoryBackup).catch(() => false))) return [];
  const manifestPath = visualBibleManifestPath(outputDir);
  if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
    await tauri.removePath(directoryBackup);
    return [];
  }
  if (await manifestAndArtifactsAreValid(`${directoryBackup}/visual-bible.json`, directoryBackup)) {
    await tauri.copyDirAll(directoryBackup, artifactDir);
    if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
      await tauri.removePath(directoryBackup);
      return ["Recovered the visual bible from an interrupted directory publication"];
    }
  }
  return [`Visual-bible directory backup was retained because neither destination nor backup validated: ${directoryBackup}`];
}

async function recoverManifestBackup(outputDir: string, artifactDir: string): Promise<string[]> {
  const manifestPath = visualBibleManifestPath(outputDir);
  const manifestBackup = `${manifestPath}.replace-backup`;
  if (!(await tauri.pathExists(manifestBackup).catch(() => false))) return [];
  if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
    await tauri.removePath(manifestBackup);
    return [];
  }
  if (await manifestAndArtifactsAreValid(manifestBackup, artifactDir)) {
    await tauri.copyFile(manifestBackup, manifestPath);
    if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
      await tauri.removePath(manifestBackup);
      return ["Recovered the visual-bible manifest from an interrupted publication"];
    }
  }
  return [`Visual-bible manifest backup was retained because neither destination nor backup validated: ${manifestBackup}`];
}

async function recoverTemporaryManifest(outputDir: string, artifactDir: string): Promise<string[]> {
  const manifestPath = visualBibleManifestPath(outputDir);
  const temporaryManifest = `${manifestPath}.tmp`;
  if (!(await tauri.pathExists(temporaryManifest).catch(() => false))) return [];
  if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
    await tauri.removePath(temporaryManifest);
    return [];
  }
  if (await manifestAndArtifactsAreValid(temporaryManifest, artifactDir)) {
    await tauri.copyFile(temporaryManifest, manifestPath);
    if (await manifestAndArtifactsAreValid(manifestPath, artifactDir)) {
      await tauri.removePath(temporaryManifest);
      return ["Recovered the visual-bible manifest from an interrupted initial publication"];
    }
  }
  return [`Temporary visual-bible manifest was retained because it could not be validated: ${temporaryManifest}`];
}

/**
 * 读取视觉守门清单。
 * activeCharacterIds：当前项目实际使用的角色 id（来自磁盘 cards.json）。
 * 只校验这些角色——项目换过小说/重新提取后，清单里常残留上一版的角色，
 * 它们永远不会有 approved 标记；若一并校验，每次读完都会把 approved 打回 stale，
 * 于是「刚批准就失效 → 图像阶段永远拿不到守门通过 → 图片一张也生成不出来」。
 * 省略该参数时保持旧行为（校验清单里的全部角色）。
 */
export async function loadVisualBible(outputDir: string, activeCharacterIds?: string[]): Promise<VisualBibleLoadResult> {
  let warnings: string[];
  try {
    warnings = await recoverVisualBibleStorage(outputDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings = [`Visual-bible recovery failed; backups were retained: ${message}`];
  }
  const manifestPath = visualBibleManifestPath(outputDir);
  if (!(await tauri.pathExists(manifestPath).catch(() => false))) {
    // 提示性状态而非错误：首次出图前本就没有清单，管线会自动创建草稿
    return { visualBible: null, warnings: [...warnings, "还没有视觉守门清单：首次生成图片时会自动创建草稿并请你确认（无需手动处理）"] };
  }
  try {
    const { text } = await tauri.readTextFile(manifestPath);
    const visualBible = parseManifest(JSON.parse(text));
    if (visualBible.status === "approved") {
      const known = new Set(Object.keys(visualBible.characters));
      const scoped = activeCharacterIds
        ? [...new Set(activeCharacterIds)].filter((id) => known.has(id))
        : Object.keys(visualBible.characters);
      const validation = await validateVisualBibleForApproval(outputDir, visualBible, scoped);
      if (!validation.valid) {
        visualBible.status = "stale";
        delete visualBible.approvedAt;
        warnings.push(...validation.errors.map((error) => `Approved visual bible is stale: ${error}`));
        try {
          await saveVisualBible(outputDir, visualBible);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`Failed to persist stale visual-bible state: ${message}`);
        }
      }
    }
    return { visualBible, warnings };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { visualBible: null, warnings: [...warnings, `Visual bible manifest is corrupt: ${message}`] };
  }
}

function parseLegacyImage(rawImage: string): { dataB64: string; mime: string } {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(rawImage.trim());
  // B84：旧实现要求 length % 4 === 0，直接拒绝无 padding 的 base64；
  // 部分第三方/旧版数据是 URL-safe（-_）且省略 padding 的，先规范化再校验。
  let dataB64 = (match?.[2] ?? rawImage)
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (!dataB64) throw new Error("Image payload is not valid bounded base64 data");
  const remainder = dataB64.length % 4;
  if (remainder === 1) throw new Error("Image payload is not valid bounded base64 data");
  if (remainder === 2) dataB64 += "==";
  else if (remainder === 3) dataB64 += "=";
  if (dataB64.length > MAX_IMAGE_BASE64_LENGTH || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataB64)) {
    throw new Error("Image payload is not valid bounded base64 data");
  }
  return { dataB64, mime: imageMimeForBase64(dataB64, match ? normalizeImageMime(match[1]) : "image/png") };
}

function hasSupportedImageSignature(dataB64: string): boolean {
  const prefix = dataB64.slice(0, 24);
  const bytes = typeof Buffer !== "undefined"
    ? new Uint8Array(Buffer.from(prefix, "base64"))
    : Uint8Array.from(atob(prefix), (character) => character.charCodeAt(0));
  const isPng = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isWebp = String.fromCharCode(...bytes.slice(0, 4)) === "RIFF"
    && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  return isPng || isJpeg || isWebp;
}

async function validateImageArtifact(outputDir: string, storedPath: string, label: string): Promise<string | null> {
  return validateImageArtifactAtDir(visualBibleDir(outputDir), storedPath, label);
}

async function validateImageArtifactAtDir(artifactDir: string, storedPath: string, label: string): Promise<string | null> {
  const path = visualBibleArtifactPath(artifactDir, storedPath);
  if (!(await tauri.pathExists(path).catch(() => false))) return `${label} is missing: ${storedPath}`;
  try {
    const parsed = parseLegacyImage(await tauri.readFileBase64(path));
    if (!hasSupportedImageSignature(parsed.dataB64)) return `${label} is not a supported PNG, JPEG, or WebP image: ${storedPath}`;
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `${label} is empty or invalid (${storedPath}): ${message}`;
  }
}

async function validateStoredArtifacts(
  artifactDir: string,
  bible: ProjectVisualBible,
): Promise<string[]> {
  const errors: string[] = [];
  const styleError = await validateImageArtifactAtDir(artifactDir, bible.styleReferencePath, "Style reference");
  if (styleError) errors.push(styleError);
  for (const [characterId, character] of Object.entries(bible.characters)) {
    const sheetError = await validateImageArtifactAtDir(
      artifactDir,
      character.threeViewPath,
      `Character ${characterId} three-view`,
    );
    if (sheetError) errors.push(sheetError);
    // B72：服装锚点也要做存在性/可解码校验——缺失时换装立绘会回退默认装三视图，
    // 但守门面板与批准流程必须明确暴露缺失，否则批准后玩家看到的换装形象与设定不符。
    for (const [costumeId, sheet] of Object.entries(character.costumeSheets ?? {})) {
      const costumeError = await validateImageArtifactAtDir(
        artifactDir,
        sheet.threeViewPath,
        `Character ${characterId} costume "${costumeId}" three-view`,
      );
      if (costumeError) errors.push(costumeError);
    }
    if (character.sourceReferencePath) {
      const sourceError = await validateImageArtifactAtDir(
        artifactDir,
        character.sourceReferencePath,
        `Character ${characterId} source reference`,
      );
      if (sourceError) errors.push(sourceError);
    }
  }
  return errors;
}

async function prepareLegacyMigrations(
  artifactDir: string,
  manifest: ProjectVisualBible,
  cards: CharacterCard[],
  artifactRevision: string,
): Promise<LegacyMigration[]> {
  const migrations: LegacyMigration[] = [];
  for (const card of cards) {
    if (!card.referenceImage || !manifest.characters[card.id]) continue;
    const image = parseLegacyImage(card.referenceImage);
    if (!hasSupportedImageSignature(image.dataB64)) throw new Error(`Legacy character reference is not a supported image: ${card.id}`);
    const canonicalPath = canonicalCharacterReferencePath(card.id, image.mime);
    const existingRelativePath = card.referenceImagePath
      ?? manifest.characters[card.id].sourceReferencePath
      ?? canonicalPath;
    const existingPath = visualBibleArtifactPath(artifactDir, existingRelativePath);
    const existingPathExists = await tauri.pathExists(existingPath).catch(() => false);
    const relativePath = existingPathExists
      ? existingRelativePath
      : revisionedArtifactPath(canonicalPath, artifactRevision);
    const destination = visualBibleArtifactPath(artifactDir, relativePath);
    if (existingPathExists) {
      const existing = (await tauri.readFileBase64(destination)).replace(/\s+/g, "");
      if (existing !== image.dataB64) throw new Error(`Legacy character reference conflict: ${card.id}`);
    } else {
      await tauri.writeFileBase64(destination, image.dataB64);
    }
    if (!(await tauri.pathExists(destination).catch(() => false))
      || (await tauri.readFileBase64(destination)).replace(/\s+/g, "") !== image.dataB64) {
      throw new Error(`Failed to migrate character reference: ${card.id}`);
    }
    manifest.characters[card.id].sourceReferencePath = relativePath;
    const sourceRevision = Math.max(1, characterSourceRevision(manifest.characters[card.id]));
    manifest.characters[card.id].sourceRevision = sourceRevision;
    if (manifest.characters[card.id].sheetSourceRevision === undefined) {
      manifest.characters[card.id].sheetSourceRevision = sourceRevision;
    }
    migrations.push({ card, relativePath });
  }
  return migrations;
}

function cloneVisualBible(bible: ProjectVisualBible): ProjectVisualBible {
  return {
    ...bible,
    ...(bible.pendingInvalidation ? { pendingInvalidation: clonePendingInvalidation(bible.pendingInvalidation) } : {}),
    ...(bible.cacheBinding ? { cacheBinding: cloneCacheBinding(bible.cacheBinding) } : {}),
    ...(bible.visualInputs ? { visualInputs: cloneVisualInputSignature(bible.visualInputs) } : {}),
    characters: Object.fromEntries(Object.entries(bible.characters).map(([id, character]) => [id, {
      ...character,
      ...(character.actionIds ? { actionIds: [...character.actionIds] } : {}),
      ...(character.costumeSheets ? { costumeSheets: cloneCostumeSheets(character.costumeSheets) } : {}),
    }])),
  };
}

function cloneCostumeSheets(sheets: Record<string, VisualBibleCostumeSheet>): Record<string, VisualBibleCostumeSheet> {
  return Object.fromEntries(Object.entries(sheets).map(([costumeId, sheet]) => [costumeId, { ...sheet }]));
}

function syncVisualBible(target: ProjectVisualBible, source: ProjectVisualBible): void {
  target.version = source.version;
  target.status = source.status;
  target.styleSource = source.styleSource;
  target.styleDescription = source.styleDescription;
  target.styleReferencePath = source.styleReferencePath;
  target.characters = Object.fromEntries(Object.entries(source.characters).map(([id, character]) => [id, {
    ...character,
    ...(character.actionIds ? { actionIds: [...character.actionIds] } : {}),
    ...(character.costumeSheets ? { costumeSheets: cloneCostumeSheets(character.costumeSheets) } : {}),
  }]));
  target.inputFingerprint = source.inputFingerprint;
  if (source.pendingInvalidation) target.pendingInvalidation = clonePendingInvalidation(source.pendingInvalidation);
  else delete target.pendingInvalidation;
  if (source.cacheBinding) target.cacheBinding = cloneCacheBinding(source.cacheBinding);
  else delete target.cacheBinding;
  if (source.visualInputs) target.visualInputs = cloneVisualInputSignature(source.visualInputs);
  else delete target.visualInputs;
  if (source.approvedAt) target.approvedAt = source.approvedAt;
  else delete target.approvedAt;
}

async function mutateAndPublishVisualBible(
  outputDir: string,
  work: (artifactDir: string, artifactRevision: string) => Promise<VisualBibleMutation>,
  syncTarget?: ProjectVisualBible,
): Promise<ProjectVisualBible> {
  const queueKey = normalizePath(outputDir).replace(/\/$/, "");
  const previousPublish = visualBiblePublishQueues.get(queueKey);
  const runPublish = async (): Promise<ProjectVisualBible> => {
    const recoveryWarnings = await recoverVisualBibleStorage(outputDir);
    const unresolvedRecovery = recoveryWarnings.filter((warning) => !warning.startsWith("Recovered"));
    if (unresolvedRecovery.length > 0) throw new Error(unresolvedRecovery.join("; "));
    if (syncTarget) validateCharacterAssetKeys(characterCardsFromVisualBible(syncTarget));
    return publishVisualBibleMutation(outputDir, work, syncTarget);
  };
  const currentPublish = previousPublish?.then(runPublish, runPublish) ?? runPublish();
  visualBiblePublishQueues.set(queueKey, currentPublish);
  try {
    return await currentPublish;
  } finally {
    if (visualBiblePublishQueues.get(queueKey) === currentPublish) visualBiblePublishQueues.delete(queueKey);
  }
}

/** B79：清单状态签名（规范化后的完整 JSON）。基线与当前都走同一序列化口径，避免字段顺序误报。 */
async function manifestStateSignatureAt(outputDir: string): Promise<string | null> {
  const manifest = await readManifestAtPath(visualBibleManifestPath(outputDir));
  if (!manifest) return null;
  try {
    return JSON.stringify(manifestForSave(manifest));
  } catch {
    return null;
  }
}

function manifestStateSignatureOf(bible: ProjectVisualBible): string | null {
  try {
    return JSON.stringify(manifestForSave(bible));
  } catch {
    return null;
  }
}

async function publishVisualBibleMutation(
  outputDir: string,
  work: (artifactDir: string, artifactRevision: string) => Promise<VisualBibleMutation>,
  syncTarget?: ProjectVisualBible,
): Promise<ProjectVisualBible> {
  const artifactDir = visualBibleDir(outputDir);
  await tauri.mkdirAll(artifactDir);
  // B79：记录 work（可能长达数分钟：LLM/图像生成）开始前的清单基线。
  // 清单是整单覆盖写，若 work 期间清单被其他写入改动，基于旧快照发布会把并发变更静默覆盖。
  const baselineSignature = await manifestStateSignatureAt(outputDir);
  const artifactRevision = `${Date.now().toString(36)}-${++artifactSequence}`;
  const mutation = await work(artifactDir, artifactRevision);
  // work 期间清单被改动：若调用方快照（syncTarget）已被同进程前序发布同步为当前状态，视为已合并继续；
  // 否则拒绝本次覆盖并提示刷新重试（外部写入/异源旧快照），避免静默丢失并发变更。
  const currentSignature = await manifestStateSignatureAt(outputDir);
  if (currentSignature !== baselineSignature) {
    const snapshotSignature = syncTarget ? manifestStateSignatureOf(syncTarget) : null;
    if (!snapshotSignature || snapshotSignature !== currentSignature) {
      throw new VisualBibleConcurrencyError("清单在本次操作期间被其他操作修改，为避免覆盖这些变更已放弃提交；请刷新后重试");
    }
  }
  const manifest = manifestForSave(mutation.bible);
  syncManifestActionIds(manifest, mutation.cards ?? []);
  const migrations = await prepareLegacyMigrations(
    artifactDir,
    manifest,
    mutation.cards ?? [],
    artifactRevision,
  );
  const canonicalManifest = manifestForSave(manifest);
  await writeManifestAtomically(artifactDir, canonicalManifest);
  // 1407：清单落盘后同步 cards.json（描述重生成/全局重生成的新 prompt 此前只进清单与内存，
  // 管线按 cards.json 旧 prompt 出图、重启后回退）。失败只记 warn，见 syncMutationCardsToDisk。
  for (const migration of migrations) {
    migration.card.referenceImagePath = migration.relativePath;
    delete migration.card.referenceImage;
  }
  if (mutation.cards?.length) {
    try {
      await syncMutationCardsToDisk(outputDir, mutation.cards);
    } catch (e) {
      logger.warn("visualBible", `卡片同步失败（${errMsg(e).slice(0, 120)}），内存与清单为新值，重启后可能回退`, { outputDir });
    }
  }
  if (syncTarget) syncVisualBible(syncTarget, canonicalManifest);
  try {
    await mutation.afterPublish?.();
  } catch (error) {
    // B81：清单此时已落盘，错误信息必须让调用方知道状态已变更（而不是像完全没提交一样）
    throw new Error(`视觉守门清单已发布，但发布后处理失败（状态已落盘，刷新后可继续）：${errMsg(error)}`);
  }
  // B81：显式「发布后拒绝」——清单已按 commit 语义落盘（stale），此处再抛给调用方展示原因
  if (mutation.rejection) throw new VisualBibleMutationRejectedError(mutation.rejection);
  return canonicalManifest;
}

function syncManifestActionIds(manifest: ProjectVisualBible, cards: CharacterCard[]): void {
  for (const card of cards) {
    const character = manifest.characters[card.id];
    if (!character) continue;
    const actionIds = productionActionIds(card);
    if (actionIds.length > 0) character.actionIds = actionIds;
    else delete character.actionIds;
  }
}

async function writeManifestAtomically(artifactDir: string, bible: ProjectVisualBible): Promise<void> {
  const manifestPath = visualBibleArtifactPath(artifactDir, "visual-bible.json");
  const temporaryManifestPath = `${manifestPath}.tmp`;
  await tauri.writeTextFile(temporaryManifestPath, JSON.stringify(bible, null, 2));
  await tauri.replacePath(temporaryManifestPath, manifestPath);
}

export async function saveVisualBible(
  outputDir: string,
  bible: ProjectVisualBible,
  cards: CharacterCard[] = [],
): Promise<void> {
  validateCharacterAssetKeys(cards.length > 0 ? cards : characterCardsFromVisualBible(bible));
  await mutateAndPublishVisualBible(outputDir, async () => ({
    bible: cloneVisualBible(bible),
    cards,
  }), bible);
}

/**
 * 64 位 FNV-1a。
 *
 * #1500：曾尝试把 BigInt 换成 32 位分量整数乘法（担心逐字节 BigInt 太慢）。**实测否决**：
 * 本机基准 BigInt 版约 1.2 GB/s（2MB 输入 27ms、40MB 输入 569ms），纯整数版反而略慢
 * （V8 的 BigInt 小整数路径已足够快，而分量拆解引入了额外算术）。指纹的真实开销在
 * **文件 I/O**（把每张参考图整份读入并 base64），不在哈希本身，故此处保持原实现。
 * 保持原实现同时意味着所有既有指纹逐位不变——不会因为"算法变了"而误判输入已变化、
 * 触发全量重画。
 */
function imagePayloadHash(imageB64: string): string {
  const payload = parseLegacyImage(imageB64).dataB64;
  return visualInputHash(payload);
}

async function readCharacterReferencePayloads(
  artifactDir: string,
  characters: Record<string, VisualBibleCharacter>,
): Promise<Record<string, string>> {
  const payloads: Record<string, string> = {};
  const withReferences = Object.entries(characters).filter(([, character]) => character.sourceReferencePath);
  await Promise.all(withReferences.map(async ([characterId, character]) => {
    payloads[characterId] = await tauri.readFileBase64(
      visualBibleArtifactPath(artifactDir, character.sourceReferencePath!),
    );
  }));
  return payloads;
}

/**
 * 角色视觉输入签名：三视图提示词优先、否则立绘提示词。口径与 createDraftCharacters 存进
 * bible.characters[id].prompt 的值完全一致，因此可以直接比较。
 */
export function characterVisualSignature(
  card: Pick<CharacterCard, "imagePrompt" | "threeViewPrompt">,
  referenceB64?: string,
  costumeSheets?: Record<string, { revision: number; prompt: string }>,
): string {
  const costumes = Object.entries(costumeSheets ?? {})
    .map(([costumeId, sheet]) => `${costumeId}:${sheet.revision}:${normalizeStyleDescription(sheet.prompt)}`)
    .sort();
  return visualInputHash(JSON.stringify({
    imagePrompt: normalizeStyleDescription(card.imagePrompt),
    threeViewPrompt: normalizeStyleDescription(card.threeViewPrompt ?? ""),
    referenceHash: referenceB64 ? imagePayloadHash(referenceB64) : "",
    costumes,
  }));
}

/** 画风级视觉输入签名：风格来源、风格描述、风格参考图内容。 */
function styleVisualSignature(input: {
  styleSource: StyleSource;
  styleDescription: string;
  sourceReferenceB64?: string;
}): string {
  return visualInputHash(JSON.stringify({
    styleSource: input.styleSource,
    styleDescription: normalizeStyleDescription(input.styleDescription),
    sourceReferenceHash: input.sourceReferenceB64 ? imagePayloadHash(input.sourceReferenceB64) : "",
  }));
}

export function buildVisualInputSignature(input: {
  characters: readonly CharacterCard[];
  styleSource: StyleSource;
  styleDescription: string;
  sourceReferenceB64?: string;
  characterReferenceB64?: Record<string, string>;
  costumeSheets?: Record<string, Record<string, { revision: number; prompt: string }>>;
}): VisualInputSignature {
  const characters: Record<string, string> = {};
  for (const card of input.characters) {
    characters[card.id] = characterVisualSignature(
      card,
      input.characterReferenceB64?.[card.id],
      input.costumeSheets?.[card.id],
    );
  }
  return {
    style: styleVisualSignature({
      styleSource: input.styleSource,
      styleDescription: input.styleDescription,
      sourceReferenceB64: input.sourceReferenceB64,
    }),
    characters,
  };
}

/**
 * 指纹变化后真正需要作废的图像范围：把「当前视觉输入签名」与「上次批准时记录的基线」对比。
 *
 * previous 缺失（旧项目还没有基线）时返回 undefined —— 没有任何依据时绝不猜「全书作废」：
 * 换画风/重生成三视图/换参考图这些真正的视觉改动，本身就会在对应接口里排队显式范围，
 * 这里的指纹推断只是兜底。
 *
 * 只比「看得见的输入」：小说正文改动、重新分章这类与画风无关的指纹变化不再清空任何图像。
 */
export function visualInvalidationScope(
  previous: VisualInputSignature | undefined,
  current: VisualInputSignature,
): VisualBiblePendingInvalidation | undefined {
  if (!previous) return undefined;
  if (previous.style !== current.style) return { scope: "global" };
  const changed = Object.keys(current.characters)
    .filter((characterId) => previous.characters[characterId] !== current.characters[characterId])
    .sort();
  return changed.length ? { scope: "characters", characterIds: changed } : undefined;
}

export function computeVisualBibleFingerprint(input: VisualBibleFingerprintInput): string {
  const chapters = input.novel.chapters
    .filter((chapter) => chapter.enabled !== false)
    .sort((a, b) => a.index - b.index)
    .map((chapter) => ({ index: chapter.index, text: chapter.text.replace(/\r\n/g, "\n") }));
  const characters = input.characters
    .map((character) => ({
      id: character.id,
      imagePrompt: normalizeStyleDescription(character.imagePrompt),
      threeViewPrompt: normalizeStyleDescription(character.threeViewPrompt ?? ""),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const sourceReferenceHash = input.sourceReferenceB64 ? imagePayloadHash(input.sourceReferenceB64) : "";
  const characterReferenceHashes = Object.entries(input.characterReferenceB64 ?? {})
    .map(([characterId, payload]) => ({ characterId, hash: imagePayloadHash(payload) }))
    .sort((a, b) => a.characterId.localeCompare(b.characterId));
  return `v1-${visualInputHash(JSON.stringify({
    chapters,
    characters,
    styleSource: input.styleSource,
    styleDescription: normalizeStyleDescription(input.styleDescription),
    sourceReferenceHash,
    characterReferenceHashes,
  }))}`;
}

interface VisualInputPayloads {
  sourceReferenceB64?: string;
  characterReferenceB64: Record<string, string>;
}

/** 读取出图输入里的参考图载荷（风格参考图 + 逐角色身份参考图）。 */
async function gatherVisualInputPayloads(
  outputDir: string,
  bible: Pick<ProjectVisualBible, "styleSource" | "styleReferencePath" | "characters">,
  characters: readonly CharacterCard[],
): Promise<VisualInputPayloads> {
  const sourceReferenceB64 = bible.styleSource === "reference_image"
    ? await tauri.readFileBase64(visualBiblePath(outputDir, bible.styleReferencePath))
    : undefined;
  const characterReferenceB64: Record<string, string> = {};
  for (const card of characters) {
    const sourcePath = bible.characters[card.id]?.sourceReferencePath ?? card.referenceImagePath;
    if (card.referenceImage) {
      characterReferenceB64[card.id] = parseLegacyImage(card.referenceImage).dataB64;
    } else if (sourcePath) {
      characterReferenceB64[card.id] = await tauri.readFileBase64(visualBiblePath(outputDir, sourcePath));
    }
  }
  return { sourceReferenceB64, characterReferenceB64 };
}

/**
 * 与出图输入一一对应的视觉签名（不含小说正文/分章）。
 * 批准时写进 ProjectVisualBible.visualInputs，之后指纹变化时用它判断影响范围。
 */
async function computeProjectVisualInputSignature(
  outputDir: string,
  bible: Pick<ProjectVisualBible, "styleSource" | "styleDescription" | "styleReferencePath" | "characters">,
  characters: readonly CharacterCard[],
): Promise<VisualInputSignature> {
  const payloads = await gatherVisualInputPayloads(outputDir, bible, characters);
  const costumeSheets: Record<string, Record<string, { revision: number; prompt: string }>> = {};
  for (const [characterId, character] of Object.entries(bible.characters)) {
    costumeSheets[characterId] = character.costumeSheets ?? {};
  }
  return buildVisualInputSignature({
    characters,
    styleSource: bible.styleSource,
    styleDescription: bible.styleDescription,
    sourceReferenceB64: payloads.sourceReferenceB64,
    characterReferenceB64: payloads.characterReferenceB64,
    costumeSheets,
  });
}

export async function computeProjectVisualBibleFingerprint(
  outputDir: string,
  bible: Pick<ProjectVisualBible, "styleSource" | "styleDescription" | "styleReferencePath" | "characters">,
  novel: NovelDoc,
  characters: CharacterCard[],
): Promise<string> {
  const { sourceReferenceB64, characterReferenceB64 } = await gatherVisualInputPayloads(outputDir, bible, characters);
  // 服装三视图纳入指纹：增删服装 / 重生成服装锚点都会使视觉守门过期待确认；
  // 无服装时保持原指纹，避免升级后误判全部项目过期
  const costumeEntries = Object.entries(bible.characters)
    .flatMap(([characterId, character]) => Object.entries(character.costumeSheets ?? {})
      .map(([costumeId, sheet]) => `${characterId}:${costumeId}:${sheet.revision}:${normalizeStyleDescription(sheet.prompt)}`))
    .sort();
  const baseFingerprint = await computeVisualBibleFingerprint({
    novel,
    characters,
    styleSource: bible.styleSource,
    styleDescription: bible.styleDescription,
    sourceReferenceB64,
    characterReferenceB64,
  });
  return costumeEntries.length ? `${baseFingerprint}-ct${visualInputHash(JSON.stringify(costumeEntries))}` : baseFingerprint;
}

export function assertVisualBibleApprovalStatus(
  bible: ProjectVisualBible | null | undefined,
): asserts bible is ProjectVisualBible {
  if (!bible || bible.status !== "approved" || !bible.inputFingerprint) {
    throw new VisualBibleApprovalRequiredError();
  }
}

export async function assertVisualBibleReadyForImages(
  outputDir: string,
  bible: ProjectVisualBible | null | undefined,
  novel: NovelDoc,
  characters: CharacterCard[],
): Promise<void> {
  assertVisualBibleApprovalStatus(bible);
  let currentFingerprint: string;
  try {
    currentFingerprint = await computeProjectVisualBibleFingerprint(outputDir, bible, novel, characters);
  } catch (error) {
    if (error instanceof ReferenceImageError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ReferenceImageError(`Visual-bible fingerprint reference could not be read: ${message}`, "REFERENCE_MISSING");
  }
  if (currentFingerprint === bible.inputFingerprint) return;
  await refreshVisualBibleFingerprint(outputDir, bible, currentFingerprint, characters);
  throw new VisualBibleApprovalRequiredError("小说、角色或风格输入已经变化，视觉守门已标记为失效");
}

/**
 * 1409：批准/确认英文报错 → 中文 t() key 映射表。
 * 约定：key 即中文原文（i18n 以 zh-CN 为基准，缺翻译回退原文），调用方（面板）用
 * localizeVisualBibleApprovalError(s) 把 errors 数组转中文后再渲染。
 * core 内原英文字符串保持不变（测试与日志口径依赖），只新增映射，不改抛错语义。
 * i18n 词典（en/ja/ko/zh-TW）由词典负责人补翻译，所需 key 见本函数返回与下方上报清单。
 */
interface LocalizedApprovalError {
  key: string;
  params?: Record<string, string | number>;
  fallback: string;
}

export function localizeVisualBibleApprovalError(error: string): LocalizedApprovalError {
  const fallback = error;
  let m: RegExpMatchArray | null;
  if (error === "Style description is empty") {
    return { key: "风格描述为空，请先填写风格描述", fallback };
  }
  if ((m = /^Character (.+) is missing from the visual bible(?:: (.+))?$/.exec(error))) {
    return { key: "角色「{id}」在视觉守门中缺失，请先同步卡片或重建草稿", params: { id: m[1] }, fallback };
  }
  if ((m = /^Character (.+) is missing from visual bible: (.+)$/.exec(error))) {
    return { key: "角色「{id}」在视觉守门中缺失", params: { id: m[2] ?? m[1] }, fallback };
  }
  if ((m = /^Character (.+) has not been accepted$/.exec(error))) {
    return { key: "角色「{id}」的三视图尚未确认，请先点「确认此角色」", params: { id: m[1] }, fallback };
  }
  if ((m = /^Character (.+) three-view does not match the current source revision(?:: (.+))?$/.exec(error))) {
    return { key: "角色「{id}」的三视图与当前参考图版本不一致，请重新生成三视图", params: { id: m[1] }, fallback };
  }
  if ((m = /^Character (.+) costume "(.+)" three-view(.*)$/.exec(error))) {
    return { key: "角色「{id}」服装「{costume}」的三视图缺失或不可读，请重新生成该服装锚点{detail}", params: { id: m[1], costume: m[2], detail: m[3] ? `：${m[3].replace(/^[:\s]+/, "")}` : "" }, fallback };
  }
  if ((m = /^Character (.+) three-view(.*)$/.exec(error))) {
    return { key: "角色「{id}」的三视图缺失或不可读，请重新生成三视图{detail}", params: { id: m[1], detail: m[2] ? `：${m[2].replace(/^[:\s]+/, "")}` : "" }, fallback };
  }
  if ((m = /^Character (.+) source reference(.*)$/.exec(error))) {
    return { key: "角色「{id}」的来源参考图缺失或不可读，请重新上传参考图{detail}", params: { id: m[1], detail: m[2] ? `：${m[2].replace(/^[:\s]+/, "")}` : "" }, fallback };
  }
  if ((m = /^Style reference(.*)$/.exec(error))) {
    return { key: "风格参考图缺失或不可读，请重新生成示例图或替换参考图{detail}", params: { detail: m[1] ? `：${m[1].replace(/^[:\s]+/, "")}` : "" }, fallback };
  }
  if (error.startsWith("Visual bible fingerprint is empty or stale")) {
    return { key: "视觉守门指纹已过期，请点「刷新指纹」后重试", fallback };
  }
  if ((m = /^Visual bible fingerprint could not be computed: ([\s\S]+)$/.exec(error))) {
    return { key: "视觉守门指纹计算失败：{detail}", params: { detail: m[1].slice(0, 160) }, fallback };
  }
  if ((m = /^Visual bible cannot be approved: ([\s\S]+)$/.exec(error))) {
    return { key: "视觉守门暂不能批准：{detail}", params: { detail: m[1].slice(0, 300) }, fallback };
  }
  if ((m = /^Approved visual bible is stale: ([\s\S]+)$/.exec(error))) {
    return { key: "已批准的视觉守门已失效：{detail}", params: { detail: m[1].slice(0, 300) }, fallback };
  }
  return { key: fallback, fallback };
}

/** 1409：批量映射（面板批准条 approvalErrors.join 前调用）。 */
export function localizeVisualBibleApprovalErrors(errors: string[]): LocalizedApprovalError[] {
  return errors.map(localizeVisualBibleApprovalError);
}

export async function validateVisualBibleForApproval(
  outputDir: string,
  bible: ProjectVisualBible,
  mainCharacterIds: string[],
): Promise<VisualBibleApprovalResult> {
  const errors: string[] = [];
  if (!normalizeStyleDescription(bible.styleDescription)) errors.push("Style description is empty");
  const styleError = await validateImageArtifact(outputDir, bible.styleReferencePath, "Style reference");
  if (styleError) errors.push(styleError);
  // 9 角色就是 20+ 次读盘：逐角色串行 await 会把"确认此角色"拖慢成"半天"，
  // 改为按角色并发读盘（错误仍按角色排序回填，顺序与之前完全一致）。
  const ids = [...new Set(mainCharacterIds)].sort();
  const perCharacter = await Promise.all(ids.map(async (id): Promise<string[]> => {
    const character = bible.characters[id];
    if (!character) return [`Character ${id} is missing from the visual bible`];
    const errs: string[] = [];
    if (!character.approved) errs.push(`Character ${id} has not been accepted`);
    if (characterSourceRevision(character) !== characterSheetSourceRevision(character)) {
      errs.push(`Character ${id} three-view does not match the current source revision`);
    }
    const sheetError = await validateImageArtifact(outputDir, character.threeViewPath, `Character ${id} three-view`);
    if (sheetError) errs.push(sheetError);
    // B72：批准校验覆盖 costumeSheets[*].threeViewPath——服装锚点缺失必须给出明确错误、
    // 不允许带着缺失锚点通过批准（换装立绘会静默回退默认装，与面板不一致）。
    for (const [costumeId, sheet] of Object.entries(character.costumeSheets ?? {})) {
      const costumeError = await validateImageArtifact(
        outputDir,
        sheet.threeViewPath,
        `Character ${id} costume "${costumeId}" three-view`,
      );
      if (costumeError) errs.push(costumeError);
    }
    if (character.sourceReferencePath) {
      const sourceError = await validateImageArtifact(
        outputDir,
        character.sourceReferencePath,
        `Character ${id} source reference`,
      );
      if (sourceError) errs.push(sourceError);
    }
    return errs;
  }));
  for (const errs of perCharacter) errors.push(...errs);
  return { valid: errors.length === 0, errors };
}

/**
 * 1406 纯函数：合并显式作废范围与指纹推断范围。
 * 任一为 global 即 global；角色范围取并集并过滤掉清单里已不存在的 id、排序；
 * 均为空即 undefined（本次批准无视觉变化，只盖章不动缓存）。
 */
export function mergePendingInvalidations(
  existing: VisualBiblePendingInvalidation | undefined,
  detected: VisualBiblePendingInvalidation | undefined,
  characters: Record<string, unknown>,
): VisualBiblePendingInvalidation | undefined {
  if (existing?.scope === "global" || detected?.scope === "global") return { scope: "global" };
  const merged = [...new Set([
    ...(existing?.scope === "characters" ? existing.characterIds : []),
    ...(detected?.scope === "characters" ? detected.characterIds : []),
  ])].filter((id) => !!characters[id]).sort();
  return merged.length ? { scope: "characters", characterIds: merged } : undefined;
}

export async function approveVisualBible(
  outputDir: string,
  bible: ProjectVisualBible,
  request: VisualBibleApprovalRequest,
): Promise<ProjectVisualBible> {
  validateCharacterAssetKeys(request.characters);
  await mutateAndPublishVisualBible(outputDir, async () => {
    let currentFingerprint: string;
    try {
      currentFingerprint = await computeProjectVisualBibleFingerprint(
        outputDir,
        bible,
        request.novel,
        request.characters,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return staleRejectedMutation(bible, `Visual bible fingerprint could not be computed: ${message}`);
    }
    if (!bible.inputFingerprint || bible.inputFingerprint !== currentFingerprint) {
      // 1406：草稿/失效态自动对齐——卡片保存、描述重生成、全局重生成、服装锚点重生成
      // 四条路径改的正是计入指纹的输入（imagePrompt/threeViewPrompt/锚点 revision），
      // 而面板只在挂载时同步一次指纹，同挂载期改完后批准必然撞 stale。
      // 面板侧补 refreshFingerprint 调用需改 VisualBiblePanel（禁区，转交）；core 侧兜底：
      // 非 approved 态不再直接拒绝，而是在批准时按当前输入对齐（最终 approved.inputFingerprint
      // 本来就要写成 current），并把指纹推断范围并入作废决策，保证外部改动仍会清缓存。
      // 已 approved 态仍拒绝：那是真正的「批准后输入又变了」，需显式刷新标 stale。
      // 指纹缺失的 draft/stale 同样走自动对齐（旧项目升级/从未同步过时直接拒绝会复现
      // 「无刷新入口只能切页重进」的死路，而批准本就要把 inputFingerprint 写成 current）。
      if (bible.status === "approved") {
        return staleRejectedMutation(bible, "Visual bible fingerprint is empty or stale; refresh the draft before approval");
      }
      // 非 approved 态：best-effort 推断作废范围（参考图读不到等失败时保持原范围继续，
      // 不因推断失败阻断批准——校验环节仍会拦住缺图等问题）。
      let autoAligned: VisualBiblePendingInvalidation | undefined;
      try {
        const currentSignature = await computeProjectVisualInputSignature(outputDir, bible, request.characters);
        autoAligned = mergePendingInvalidations(
          bible.pendingInvalidation,
          visualInvalidationScope(bible.visualInputs, currentSignature),
          bible.characters,
        );
      } catch {
        autoAligned = bible.pendingInvalidation;
      }
      const validation = await validateVisualBibleForApproval(
        outputDir,
        bible,
        request.characters.map((character) => character.id),
      );
      if (!validation.valid) {
        return staleRejectedMutation(bible, `Visual bible cannot be approved: ${validation.errors.join("; ")}`);
      }
      const approved = cloneVisualBible(bible);
      const pendingInvalidation = autoAligned;
      const invalidateAll = pendingInvalidation === undefined
        ? !approved.cacheBinding
        : pendingInvalidation.scope === "global";
      const characterScope = pendingInvalidation?.scope === "characters" ? pendingInvalidation : undefined;
      approved.status = "approved";
      approved.inputFingerprint = currentFingerprint;
      approved.approvedAt = (request.now ?? (() => new Date().toISOString()))();
      approved.cacheBinding = cacheBindingAfterApproval(approved, invalidateAll, currentFingerprint);
      approved.visualInputs = await computeProjectVisualInputSignature(outputDir, approved, request.characters);
      delete approved.pendingInvalidation;
      return {
        bible: approved,
        cards: request.characters,
        afterPublish: invalidateAll
          ? () => invalidateGlobalCaches(outputDir)
          : characterScope
            ? () => invalidateCharacterScopes(outputDir, bible, request.characters, characterScope.characterIds)
            : undefined,
      };
    }
    const validation = await validateVisualBibleForApproval(
      outputDir,
      bible,
      request.characters.map((character) => character.id),
    );
    if (!validation.valid) {
      return staleRejectedMutation(bible, `Visual bible cannot be approved: ${validation.errors.join("; ")}`);
    }
    const approved = cloneVisualBible(bible);
    const pendingInvalidation = approved.pendingInvalidation;
    // 从未绑定过图像缓存（典型：刚建好的草稿）= 现存图片都不是按本守门画的，必须全部判废。
    // 否则只按显式范围判废；连范围都没有 = 本次批准没有任何视觉输入变化（例如只是小说正文变了），
    // 只盖章、不动缓存。绝不能回退成 global —— 那会把已付费的全书图片全删掉重画。
    const invalidateAll = pendingInvalidation === undefined
      ? !approved.cacheBinding
      : pendingInvalidation.scope === "global";
    const characterScope = pendingInvalidation?.scope === "characters" ? pendingInvalidation : undefined;
    approved.status = "approved";
    approved.inputFingerprint = currentFingerprint;
    approved.approvedAt = (request.now ?? (() => new Date().toISOString()))();
    approved.cacheBinding = cacheBindingAfterApproval(approved, invalidateAll, currentFingerprint);
    // 记下这次批准采用的视觉输入，作为「现存图片是按什么画的」基线
    approved.visualInputs = await computeProjectVisualInputSignature(outputDir, approved, request.characters);
    delete approved.pendingInvalidation;
    return {
      bible: approved,
      cards: request.characters,
      afterPublish: invalidateAll
        ? () => invalidateGlobalCaches(outputDir)
        : characterScope
          ? () => invalidateCharacterScopes(outputDir, bible, request.characters, characterScope.characterIds)
          : undefined,
    };
  }, bible);
  return bible;
}

function staleRejectedMutation(bible: ProjectVisualBible, message: string): VisualBibleMutation {
  const stale = cloneVisualBible(bible);
  stale.status = "stale";
  delete stale.approvedAt;
  return {
    bible: stale,
    // B81：拒绝走显式字段而不是 afterPublish 抛错，理由随错误一起展示给调用方
    rejection: message,
  };
}

export async function refreshVisualBibleFingerprint(
  outputDir: string,
  bible: ProjectVisualBible,
  currentFingerprint: string,
  characters: CharacterCard[],
): Promise<ProjectVisualBible> {
  // 指纹真变了才算视觉差异，并读参考图算出当前签名；没变就不做任何 I/O。
  const detected = bible.inputFingerprint && bible.inputFingerprint !== currentFingerprint
    ? visualInvalidationScope(
      bible.visualInputs,
      await computeProjectVisualInputSignature(outputDir, bible, characters),
    )
    : undefined;
  await mutateAndPublishVisualBible(outputDir, async () => {
    const refreshed = cloneVisualBible(bible);
    if (refreshed.inputFingerprint && refreshed.inputFingerprint !== currentFingerprint) {
      if (refreshed.status === "approved") {
        refreshed.status = "stale";
        delete refreshed.approvedAt;
      }
      if (refreshed.pendingInvalidation?.scope === "global" || detected?.scope === "global") {
        // 显式全局作废（画风/风格参考图变了）保持全局，绝不降级成角色范围
        refreshed.pendingInvalidation = { scope: "global" };
      } else {
        // 已有显式范围与指纹推断出的范围取并集：既不吞掉显式作废，也不把范围降级。
        const existing = refreshed.pendingInvalidation?.scope === "characters"
          ? refreshed.pendingInvalidation.characterIds
          : [];
        const announced = detected?.scope === "characters" ? detected.characterIds : [];
        const merged = [...new Set([...existing, ...announced])]
          .filter((characterId) => !!refreshed.characters[characterId])
          .sort();
        if (merged.length) refreshed.pendingInvalidation = { scope: "characters", characterIds: merged };
        else delete refreshed.pendingInvalidation;
      }
    }
    refreshed.inputFingerprint = currentFingerprint;
    return { bible: refreshed, cards: characters };
  }, bible);
  return bible;
}

async function assetMapExists(outputDir: string): Promise<boolean> {
  const path = `${normalizePath(outputDir).replace(/\/$/, "")}/.novel2vn/assets.json`;
  return tauri.pathExists(path);
}

async function removeCachedImages(outputDir: string, predicate: (name: string) => boolean): Promise<void> {
  const imageDir = `${normalizePath(outputDir).replace(/\/$/, "")}/.novel2vn/cache/images`;
  if (!(await tauri.pathExists(imageDir))) return;
  // 1445：此前对 listDir/removePath 完全无 try/catch，一次文件占用或目录瞬时不可读
  // 就抛，抛点又在清单落盘之后——面板报「发布失败」，该角色旧图清理被永久跳过。
  // 改为单文件 best-effort：失败记 warn 收集后继续，不阻断整单。
  let entries: { isDir: boolean; name: string; path: string }[];
  try {
    entries = await tauri.listDir(imageDir);
  } catch (e) {
    logger.warn("visualBible", `缓存目录读取失败，已跳过本次清理：${errMsg(e).slice(0, 120)}`, { outputDir });
    return;
  }
  const failures: string[] = [];
  for (const entry of entries) {
    if (entry.isDir || !predicate(entry.name)) continue;
    try {
      await tauri.removePath(entry.path);
    } catch (e) {
      failures.push(`${entry.name}(${errMsg(e).slice(0, 80)})`);
    }
  }
  if (failures.length) {
    logger.warn("visualBible", `部分缓存清理失败（已跳过，下次清理/导出时重试）：${failures.slice(0, 5).join("；")}${failures.length > 5 ? `…等${failures.length}个` : ""}`, { outputDir });
  }
}

function markChanged(bible: ProjectVisualBible): void {
  if (bible.status === "approved") bible.status = "stale";
  delete bible.approvedAt;
}

function markGlobalBibleChanged(bible: ProjectVisualBible): void {
  for (const character of Object.values(bible.characters)) character.approved = false;
  bible.pendingInvalidation = { scope: "global" };
  markChanged(bible);
}

function markCharacterBibleChanged(bible: ProjectVisualBible, characterId: string): void {
  bible.cacheBinding ??= cacheBindingFromBible(bible, bible.inputFingerprint);
  const character = bible.characters[characterId];
  if (character) {
    character.approved = false;
    character.revision += 1;
  }
  if (bible.pendingInvalidation?.scope !== "global") {
    const characterIds = new Set(bible.pendingInvalidation?.characterIds ?? []);
    characterIds.add(characterId);
    bible.pendingInvalidation = { scope: "characters", characterIds: [...characterIds].sort() };
  }
  markChanged(bible);
}

function cacheBindingFromBible(bible: ProjectVisualBible, globalFingerprint: string): VisualBibleCacheBinding {
  return {
    globalFingerprint,
    characterRevisions: Object.fromEntries(
      Object.entries(bible.characters).map(([characterId, character]) => [characterId, character.revision]),
    ),
  };
}

/** 增删角色条目后对齐缓存绑定的 key 集合（只增删 key，不动已有修订值与全局指纹）：
 * isCacheBinding 要求 key 与角色完全一致，否则整个 manifest 发布失败。 */
function reconcileCacheBindingKeys(bible: ProjectVisualBible): void {
  if (!bible.cacheBinding) return;
  for (const [id, ch] of Object.entries(bible.characters)) {
    if (!(id in bible.cacheBinding.characterRevisions)) bible.cacheBinding.characterRevisions[id] = ch.revision;
  }
  for (const id of Object.keys(bible.cacheBinding.characterRevisions)) {
    if (!bible.characters[id]) delete bible.cacheBinding.characterRevisions[id];
  }
}

function cacheBindingAfterApproval(
  bible: ProjectVisualBible,
  invalidateAll: boolean,
  currentFingerprint: string,
): VisualBibleCacheBinding {
  // 只有「全部判废」才把绑定推进到新指纹。否则必须保留旧指纹——现存的图就是按旧指纹画的，
  // 写成新指纹会让 .visual-bible-fingerprint 标记对不上 → globalCacheCurrent=false → 全书重画。
  const globalFingerprint = invalidateAll || !bible.cacheBinding
    ? currentFingerprint
    : bible.cacheBinding.globalFingerprint;
  return cacheBindingFromBible(bible, globalFingerprint);
}

/**
 * 1445 纯函数：把请求的作废 id 切分为有效/跳过。
 * 此前 invalidateCharacterScopes 遇到不在 request.characters 的 id 直接 throw，
 * 抛点在清单落盘之后——整单报「发布失败」，该角色清理被永久跳过。
 * 现改为跳过+警告（调用方记 warn），多角色时「清一半抛一半」不再发生。
 */
export function partitionInvalidationIds(
  characters: CharacterCard[],
  characterIds: string[],
): { valid: CharacterCard[]; skipped: string[] } {
  const cardsById = new Map(characters.map((character) => [character.id, character]));
  const valid: CharacterCard[] = [];
  const skipped: string[] = [];
  for (const id of characterIds) {
    const character = cardsById.get(id);
    if (!character) skipped.push(id);
    else valid.push(character);
  }
  return { valid, skipped };
}

async function invalidateCharacterScopes(
  outputDir: string,
  bible: ProjectVisualBible,
  characters: CharacterCard[],
  characterIds: string[],
): Promise<void> {
  // 1445：缺失 id 跳过+警告而不是 throw（状态已知的正常分支：条目已删/请求子集不含该卡）。
  const { valid, skipped } = partitionInvalidationIds(characters, characterIds);
  if (skipped.length) {
    logger.warn("visualBible", `作废范围跳过不在本次批准请求中的角色：${skipped.join("、")}`, { outputDir });
  }
  for (const character of valid) {
    await invalidateCharacterCaches(outputDir, characterWithHistoricalActions(bible, character));
  }
}

function characterOwnedImageTasks(character: CharacterCard): { assetIds: Set<string>; fileNames: Set<string> } {
  const actions = character.actions ?? [];
  const actionBatches = actions.length > 0
    ? Array.from({ length: Math.ceil(actions.length / 4) }, (_, index) => actions.slice(index * 4, index * 4 + 4))
    : [[]];
  const tasks = actionBatches.flatMap((actionBatch) => characterImageTasks({ ...character, actions: actionBatch }));
  return {
    assetIds: new Set(tasks.map((task) => task.id)),
    fileNames: new Set(tasks.map((task) => task.fileName)),
  };
}

async function invalidateGlobalCaches(outputDir: string): Promise<void> {
  await removeCachedImages(outputDir, () => true);
  if (!(await assetMapExists(outputDir))) return;
  await updateAssetMap(outputDir, (assets) => {
    assets.bg = {};
    assets.cg = {};
    assets.figure = {};
    assets.item = {};
    // 1444：此前漏掉 assets.shot——图片小说分镜落在同一缓存目录（imageStory 经 runImageTask），
    // 全局作废删文件却不清映射，assets.json 里全是死链，渲染 changeBg 取不到图。
    // vocal 落在 cache/audio 不在此目录，不清。
    assets.shot = {};
  });
}

async function invalidateCharacterCaches(
  outputDir: string,
  character: CharacterCard,
): Promise<void> {
  const owned = characterOwnedImageTasks(character);
  // B69：旁路参数元数据 `<图>.meta.json` 随图一起失效，避免残留 meta 与新图张冠李戴
  const ownedFile = (name: string): boolean => owned.fileNames.has(name)
    || (name.endsWith(".meta.json") && owned.fileNames.has(name.slice(0, -".meta.json".length)));
  await removeCachedImages(outputDir, ownedFile);
  if (!(await assetMapExists(outputDir))) return;
  await updateAssetMap(outputDir, (assets) => {
    assets.figure = Object.fromEntries(
      Object.entries(assets.figure).filter(([assetId]) => !owned.assetIds.has(assetId)),
    );
  });
}

/**
 * 1447：单套服装锚点的窄范围失效。
 * 此前 regenerateCostumeSheet 复用整角色 broad 清理（全部表情+全部换装+全部动作），
 * 修一张锚点却删掉该角色 N 张已付费立绘。窄入口只删该服装的换装底图
 *（figure_<id>_ct_<ctId>_normal.png + 同名 .meta.json）并只剪 assets.figure 中
 * 对应 `${id}_ct_${ctId}` 条目；表情/动作/其它服装不动。
 * 纯任务过滤口径：按 buildImageTasks 的 task.costume 字段圈定，不拼文件名，避免
 * sanitize 口径漂移误删。
 */
export function costumeOwnedImageTasks(
  character: CharacterCard,
  costumeId: string,
): { assetIds: Set<string>; fileNames: Set<string> } {
  const actions = character.actions ?? [];  const actionBatches = actions.length > 0
    ? Array.from({ length: Math.ceil(actions.length / 4) }, (_, index) => actions.slice(index * 4, index * 4 + 4))
    : [[]];
  const tasks = actionBatches.flatMap((actionBatch) => characterImageTasks({ ...character, actions: actionBatch }));
  const narrow = tasks.filter((task) => (task as { costume?: string }).costume === costumeId);
  return {
    assetIds: new Set(narrow.map((task) => task.id)),
    fileNames: new Set(narrow.map((task) => task.fileName)),
  };
}

export async function invalidateCostumeSheetCaches(
  outputDir: string,
  character: CharacterCard,
  costumeId: string,
): Promise<void> {
  const owned = costumeOwnedImageTasks(character, costumeId);
  const ownedFile = (name: string): boolean => owned.fileNames.has(name)
    || (name.endsWith(".meta.json") && owned.fileNames.has(name.slice(0, -".meta.json".length)));
  await removeCachedImages(outputDir, ownedFile);
  if (!(await assetMapExists(outputDir))) return;
  await updateAssetMap(outputDir, (assets) => {
    assets.figure = Object.fromEntries(
      Object.entries(assets.figure).filter(([assetId]) => !owned.assetIds.has(assetId)),
    );
  });
}

export async function invalidateGlobalVisualAssets(outputDir: string, bible: ProjectVisualBible): Promise<void> {
  await mutateAndPublishVisualBible(outputDir, async () => {
    const next = cloneVisualBible(bible);
    markGlobalBibleChanged(next);
    return { bible: next, afterPublish: () => invalidateGlobalCaches(outputDir) };
  }, bible);
}

export async function invalidateCharacterVisualAssets(
  outputDir: string,
  bible: ProjectVisualBible,
  character: CharacterCard,
): Promise<void> {
  const characterId = character.id;
  const invalidationCharacter = characterWithHistoricalActions(bible, character);
  validateCharacterAssetKeys(characterCardsFromVisualBible(bible, character));
  await mutateAndPublishVisualBible(outputDir, async () => {
    if (!bible.characters[characterId]) throw new Error(`Character is missing from visual bible: ${characterId}`);
    const next = cloneVisualBible(bible);
    markCharacterBibleChanged(next, characterId);
    return { bible: next, cards: [character], afterPublish: () => invalidateCharacterCaches(outputDir, invalidationCharacter) };
  }, bible);
}
