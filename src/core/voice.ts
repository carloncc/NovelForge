import type { ChapterScript, CharacterCard, PipelineEvent, ApiConfig, FailedTask } from "./types";
import { ttsSpeech } from "../api/openaiCompatible";
import { DEFAULT_TTS_FORMAT, DEFAULT_TTS_SPEED } from "../api/universal";
import { tauri } from "../utils/tauri";
import { errMsg } from "../utils/errors";
import { cacheDirFor } from "./cache";
import { sceneVocalKey, sceneVocalKeyPart, splitLineForSpeech } from "./render";
import { ttsConfigById, narratorVoiceFor, requireVoiceLibrary, voiceLibraryFor, voiceProfileById } from "../stores/config";
import { pickVoiceForGender, voiceGenderOf } from "./minimaxVoices";
import { log as logger } from "../utils/logger";
import { readAssetMap, updateAssetMap } from "./assetMap";
import { classifyError, isPermanentAccountFailure } from "../utils/errorClassifier";
import { splitVocalFileName } from "./vocalFileName";
import { moveToRecovery } from "../utils/fileRecovery";
export { splitVocalFileName } from "./vocalFileName";

interface VoiceJob {
  key: string;
  file: string;
  text: string;
  voice: string;
  charId: string;
  ttsConfigId?: string;
  cloned: boolean;
  /** 有效语速（0.5-2）：每句标注优先，其次该 job 绑定 TTS 配置的全局值。
   *  在 buildVoiceJobs 阶段就解析成定值，缓存键与实际下发值因此天然同源（见 globalTtsParams）。 */
  speed?: number;
  /** 有效配音情绪：每句标注优先，其次全局配置；同样在构建期解析 */
  ttsEmotion?: string;
  /** 有效输出格式（mp3/wav/…）：决定文件扩展名并计入缓存键——改输出格式必须换文件 */
  format: string;
}

/* ===== MiniMax TTS 限速：RPM（每分钟请求数）极低（免费 10 / 充值 20），
   必须串行化 + 最小请求间隔，否则立即触发 code 1002 rate limit。===== */

/** 两次 MiniMax 请求的最小间隔（ms）。20 RPM ≈ 每 3s 一个；取 2.2s 留并发余量，
   免费用户（10 RPM）会触发 1002 后由退避重试自动降速。 */
const MINIMAX_TTS_MIN_INTERVAL_MS = 2200;

let minimaxTtsLastRequestAt = 0;
let minimaxTtsChain = Promise.resolve();

/** 排队执行一个 MiniMax TTS 请求：全局串行 + 保持最小间隔。返回首个 Promise 的 settled 值。 */
function minimaxTtsThrottle<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const now = Date.now();
    const wait = Math.max(0, minimaxTtsLastRequestAt + MINIMAX_TTS_MIN_INTERVAL_MS - now);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    minimaxTtsLastRequestAt = Date.now();
    return fn();
  };
  const next = minimaxTtsChain.then(run, run);
  minimaxTtsChain = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * 判断是否 MiniMax 限流错误。
 *
 * #1556：原实现是 `/1002|rate\s*limit|RPM|限流/`，比项目自己的错误分类器**窄得多**。
 * 于是 MiniMax 若把限流写成 `429`、`Too many requests`、`请求过于频繁`、`频率超限` 等
 * （分类器认、这条正则不认）的措辞，语音合成就会**跳过专门的退避重试**，
 * 直接落到兜底音色路径——结果是这一句要么用**错的音色**（音色不一致），要么整句失败进失败清单。
 * 而这几秒退避本来就能让它成功。
 *
 * 现在与 classifyError 的 rate_limit 口径对齐，保留 MiniMax 专有的 1002 / RPM。
 * classifyError 对字符串入参可直接使用（内部按 message 取文本）。
 */
export function isRateLimitError(message: string): boolean {
  // \b 边界：避免把 10025 / 请求号 req_100234 这类含 1002 子串的串误判为限流
  if (/\b1002\b|RPM/.test(message)) return true;
  return classifyError(message) === "rate_limit";
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 从错误信息里读厂商给的 `Retry-After`（秒）。
 *
 * 实测（2026-10-21，铁皮城堡 8 章）：186 句里有 7 句撞限流，而旧实现是**恒定 13s**
 * （`8000 + attempt*5000`）—— 没有指数退避、没有 jitter、也不看厂商让你等多久。
 * 结果：多客户端同时重试会二次撞墙；厂商说「等 3s」时白等 13s，说「等 60s」时 13s 后必然再撞。
 * 读到就按它等（上限 120s），读不到再用指数退避兜底。
 */
function retryAfterMsFromMessage(message: string): number | undefined {
  const m = /retry[-_ ]?after[^0-9]{0,12}(\d+(?:\.\d+)?)/i.exec(message);
  if (!m) return undefined;
  const secs = Number(m[1]);
  if (!Number.isFinite(secs) || secs <= 0) return undefined;
  return Math.min(120_000, Math.round(secs * 1000));
}

/** 失败状态仅属于一批任务中的实际 TTS 通道，重跑或切换通道时重新探测。 */
interface VoiceChannelState {
  invalidVoiceIds: Set<string>;
  permanentFailure?: string;
}

/** 音色不存在类错误：MiniMax `voice id not exist (code 2054)`，以及其它厂商的等价措辞 */
function isUnknownVoiceError(message: string): boolean {
  return /\b2054\b|voice\s*id\s*not\s*exist|voice\s*not\s*found|音色.*不存在|无效音色/i.test(message);
}

/** FNV-1a 32bit 摘要（文件命名用，非加密） */
function fnv1a(parts: (string | number | undefined)[]): string {
  let hash = 2166136261;
  for (const part of parts) {
    const s = String(part ?? "");
    for (const c of s) {
      hash ^= c.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16777619);
    }
  }
  return (hash >>> 0).toString(36);
}

function voiceFingerprint(voice: string, configId?: string): string {
  return fnv1a([`${configId ?? "default"}:${voice}`]);
}

const VOCAL_EXTS = ["mp3", "ogg", "opus", "wav", "flac", "m4a"];

/** 输出格式 → 文件扩展名。只认已知音频扩展名，未知格式一律回退 mp3：
 *  否则 splitVocalFileName 的扩展名剥离会失配（如 .mpeg），把扩展名当成 hash 段解析。 */
function vocalExtForFormat(format: string | undefined): string {
  const normalized = (format ?? "").trim().toLowerCase().replace(/^\./, "");
  return VOCAL_EXTS.includes(normalized) ? normalized : DEFAULT_TTS_FORMAT;
}

/** 配音缓存命中：精确文件名优先，否则按 stem 匹配音频扩展名。
 * runVoiceJob 会按 mime 落 ogg 等扩展名，只查 .mp3 会导致每次都 miss 重合成。 */
export async function vocalHit(dir: string, fileName: string): Promise<string | null> {
  const path = `${dir}/${fileName}`;
  try {
    if (await tauri.pathExists(path)) return path;
  } catch {
    /* ignore */
  }
  const base = fileName.replace(/\.(mp3|ogg|opus|wav|flac|m4a)$/i, "");
  for (const ext of VOCAL_EXTS) {
    const candidate = `${dir}/${base}.${ext}`;
    if (candidate === path) continue;
    try {
      if (await tauri.pathExists(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 孤儿语音内容索引：`${voiceFp}_${textHash}` → 文件路径。
 * 同一音色＋同一文本（含语速/情绪参数）即同一句话，key（章节/场景/行号）变化不影响内容，
 * 重分章/重提后可用它把旧文件认领回来，0 计费。 */
export async function buildVocalContentIndex(vocalCacheDir: string): Promise<Map<string, string>> {
  const index = new Map<string, string>();
  try {
    const entries = await tauri.listDir(vocalCacheDir);
    for (const e of entries) {
      if (e.isDir) continue;
      const parts = splitVocalFileName(e.name);
      if (parts) index.set(`${parts.fp}_${parts.hash}`, e.path);
    }
  } catch {
    /* 目录不存在 */
  }
  return index;
}

/** 配音文件名按「位置 key + 音色 + 文本 + 有效语速 + 有效情绪 + 输出格式」内容寻址。
 * 之前只按 key+音色命名：剧本改文字后 key 不变，旧 mp3 被缓存命中，
 * 游戏里显示新台词、放出来却是旧语音。文本/参数任一变化都会落新文件，旧音频自然作废。
 *
 * #发现2：语速/情绪/格式必须用**实际下发的有效值**（见 globalTtsParams）——旧实现只哈希
 * 每句标注（绝大多数台词没有标注，两项都是 undefined），于是用户在「API 配置 > TTS」改全局语速
 * 或输出格式后，旧音频照旧按同名命中（vocalHit 还会跨扩展名探测），日志宣称"全部命中缓存（0 计费）"，
 * 改动完全无效。 */
/** 未标注 speed 时下游（universal.ts 的 ttsSpeech）会兜底成这个值——缓存 key 必须用同一个数字，
 *  否则「没标注语速」与「显式标注 1.1」会算出两个不同的文件名、重复计费；而改动默认值也不会失效。
 *  现在直接复用 universal.ts 的唯一真源，避免两处各写一个 1.1 后再次漂移。 */
const DEFAULT_SPEECH_SPEED = DEFAULT_TTS_SPEED;

function voiceFileName(
  key: string,
  voice: string,
  ttsConfigId: string | undefined,
  text: string,
  speed: number | undefined,
  ttsEmotion: string | undefined,
  format: string,
): string {
  const effectiveSpeed = typeof speed === "number" ? speed : DEFAULT_SPEECH_SPEED;
  const ext = vocalExtForFormat(format);
  // 为什么 mp3 不额外并入哈希：mp3 是历史默认格式，保持哈希输入不变可以让升级前的旧缓存
  // （它们本就是 speed=1.1、无情绪、mp3 下生成的）继续命中，避免一次全库重配的无效计费。
  // 其它格式**必须**进哈希：否则 vocalHit 的跨扩展名探测会把旧 .mp3 当成新 .wav 的产物返回
  //（这正是 #发现2 里"改成 wav 却拿到 mp3 旧音频"的机制）。
  const hash = format === DEFAULT_TTS_FORMAT
    ? fnv1a([text, effectiveSpeed, ttsEmotion])
    : fnv1a([text, effectiveSpeed, ttsEmotion, format]);
  return `v_${key}_${voiceFingerprint(voice, ttsConfigId)}_${hash}.${ext}`;
}

/** 该 job 实际生效的全局 TTS 参数（每句未标注时兜底）。
 *
 * 解析口径必须与 universal.ts 的 unifiedTts 逐字一致（每句优先 → 全局 → 默认值），
 * 否则缓存键与实际下发值错位，就是「改了全局参数旧音频照样命中」的根因。
 * 取 job 自己绑定的 TTS 配置（克隆音色可能挂在另一个配置上），与 runVoiceJob 的
 * `job.ttsConfigId ? ttsConfigById(job.ttsConfigId) : cfg` 同源。 */
function globalTtsParams(cfg: ApiConfig | undefined): { speed: number; emotion?: string; format: string } {
  const extra = (cfg?.extra ?? {}) as Record<string, unknown>;
  // 格式做大小写/空白归一化：用户把 "mp3" 改成 "MP3" 不该换文件名（那是无谓的重配计费）；
  // 扩展名另经 vocalExtForFormat 收敛到已知音频扩展名。
  const rawFormat = typeof extra.ttsFormat === "string" ? extra.ttsFormat.trim().toLowerCase() : "";
  return {
    speed: typeof extra.speed === "number" ? extra.speed : DEFAULT_SPEECH_SPEED,
    emotion: typeof extra.emotion === "string" && extra.emotion ? extra.emotion : undefined,
    format: rawFormat || DEFAULT_TTS_FORMAT,
  };
}

/** 某条 job 使用的 TTS 配置（与 runVoiceJob 的 jobConfig 同源） */
function ttsConfigForJob(cfg: ApiConfig, ttsConfigId: string | undefined): ApiConfig {
  return (ttsConfigId ? ttsConfigById(ttsConfigId) : undefined) ?? cfg;
}

/** 本次实际要落盘的文件名。
 *  #1488：回退音色时（job.voice 失败 → 改用 library[0]）必须换文件名。旧实现复用了
 *  job.file（指纹按**原音色**算），于是回退产出的音频被写进「原音色」的缓存槽里，
 *  下次 vocalHit(job.file) 直接命中——永久播放错误音色，且用户以为「回退生效了」。
 *  文件名是 v_<key>_<voice指纹>_<内容hash>.<ext>，key 本身含下划线，故用 voiceFingerprint
 *  的实际值精确替换中段，不依赖 split 下标。 */
function actualVoiceFileName(job: VoiceJob, voice: string): string {
  const from = voiceFingerprint(job.voice, job.ttsConfigId);
  const to = voiceFingerprint(voice, voice === job.voice ? job.ttsConfigId : undefined);
  if (from === to) return job.file;
  // 复用 splitVocalFileName 这一唯一解析口径：key 可含下划线而 fp/hash 是 base36，
  // 所以必须「从右切最后两段」。朴素的 job.file.replace(`_${from}_`, ...) 会命中第一处，
  // 当 from 短到与 key 内片段相撞时改坏的是 key 而不是音色指纹段。
  const parsed = splitVocalFileName(job.file);
  if (!parsed || parsed.fp !== from.toLowerCase()) return job.file;
  const ext = /\.[A-Za-z0-9]+$/.exec(job.file)?.[0] ?? `.${DEFAULT_TTS_FORMAT}`;
  const key = job.file.slice(0, job.file.length - parsed.fp.length - parsed.hash.length - 3 - ext.length);
  return `${key}_${to}_${parsed.hash}${ext}`;
}

/** 把文件名末尾的扩展名换成实际落盘编码（响应 Content-Type 推出的扩展名）。
 *  请求 wav 而服务端回 mp3 时，写 .wav 会得到一个"名字骗人"的文件；缓存键已含输出格式
 *  （见 voiceFileName），改格式必然换名，所以这里按实际编码落盘不会再被旧文件冒充。 */
function withVocalExt(file: string, ext: string): string {
  return file.replace(/\.[A-Za-z0-9]+$/, `.${ext}`);
}

/** 按当前剧本算出全部配音 key（与 buildVoiceJobs 的 key 公式同源，供映射剪枝用）。
 * 长台词按 splitLineForSpeech 展开 _pN 段 key：否则剪枝会把分段映射全删，组装后长台词静默无声。 */
export function vocalKeysForChapters(chapters: ChapterScript[]): string[] {
  const keys: string[] = [];
  const pushLine = (baseKey: string, text: string): void => {
    const parts = splitLineForSpeech(text || "");
    if (parts.length <= 1) {
      keys.push(baseKey);
      return;
    }
    parts.forEach((_, si) => keys.push(sceneVocalKeyPart(baseKey, si, parts.length)));
  };
  for (const chapter of chapters) {
    for (const scene of chapter.scenes) {
      scene.lines.forEach((line, i) => pushLine(sceneVocalKey(chapter.chapter, scene.id, i), line.text));
      (scene.choices || []).forEach((choice, b) => {
        choice.lines.forEach((line, j) =>
          pushLine(sceneVocalKey(chapter.chapter, scene.id, scene.lines.length + 1000 * (b + 1) + j), line.text));
      });
    }
  }
  return keys;
}

/** 计数用非抛出变体（#1427）：音色库为空时返回 []，供看板/级联计数调用；
 * 真正执行配音仍走 buildVoiceJobs 的抛出路径（#1139 防假音色重试）。 */
export function buildVoiceJobsOrEmpty(
  cfg: ApiConfig,
  chapters: ChapterScript[],
  characters: CharacterCard[],
  chapterIndexes?: Set<number>,
): VoiceJob[] {
  if (voiceLibraryFor(cfg).length === 0) return [];
  return buildVoiceJobs(cfg, chapters, characters, chapterIndexes);
}

export function buildVoiceJobs(  cfg: ApiConfig,
  chapters: ChapterScript[],
  characters: CharacterCard[],
  chapterIndexes?: Set<number>,
): VoiceJob[] {
  // #1139：音色库为空时直接抛可读错误（各 TTS 服务均无 "default" 音色）；
  // 禁止再回退假音色逐句 400 失败重试（长篇=数百次无效请求 + 日志刷屏）。
  const library = requireVoiceLibrary(cfg);
  const fallbackVoice = library[0];
  // 旁白/独白音色：显式配置（extra.narratorVoice）优先，否则沿用旧行为（音色库第一项）。
  // 实测本项目旁白占配音行的 55%（604 条引用里 334 条），固定男声第一项会让「整部书像一个人在念」。
  const narratorVoice = narratorVoiceFor(cfg, library) || fallbackVoice;
  const charById = new Map(characters.map((c) => [c.id, c]));
  const voiceName = (charId: string): { voice: string; ttsConfigId?: string; cloned: boolean } => {
    const char = charById.get(charId);
    const profile = voiceProfileById(char?.voiceProfileId);
    if (profile) return { voice: profile.voiceId, ttsConfigId: profile.ttsConfigId, cloned: true };
    const gender = char?.gender;
    const explicit = char?.voiceName;
    if (explicit && library.includes(explicit)) {
      const voiceGender = voiceGenderOf(explicit);
      // 性别明确且与角色不符（旧项目里 AI 选错/默认回退成男声）→ 重新按性别挑选，修复「女角色男声」
      if (!gender || voiceGender === undefined || voiceGender === "other" || voiceGender === gender) {
        return { voice: explicit, cloned: false };
      }
    }
    const picked = pickVoiceForGender(library, gender, char?.id || charId);
    if (picked) return { voice: picked, cloned: false };
    const v = explicit || charId;
    if (library.includes(v)) return { voice: v, cloned: false };
    return { voice: fallbackVoice, cloned: false };
  };
  const jobs: VoiceJob[] = [];
  for (const chapter of chapters) {
    // 分章节生成：只处理选中的章节（chapter 字段为 0-based 连续索引）
    if (chapterIndexes && !chapterIndexes.has(chapter.chapter)) continue;
    for (const scene of chapter.scenes) {
      // 主流程台词：对话按角色音色，旁白/独白按默认音色（fallbackVoice）配音，避免整段静默导致 auto/快进体感断层
      scene.lines.forEach((line, i) => {
        // 超长台词按句拆段：key 与渲染层 sceneVocalKeyPart 同公式（多段统一 _pN 后缀），
        // 修复「玩家读到全文、听到的却只有前 500 字」的声画不一致（此前静默 slice(0,500)）
        const baseKey = sceneVocalKey(chapter.chapter, scene.id, i);
        const parts = splitLineForSpeech(line.text);
        if (parts.length > 1) {
          logger.info("voice", "超长台词已按句拆分配音", { key: baseKey, len: line.text.length, parts: parts.length });
        }
        parts.forEach((text, si) => {
          const key = sceneVocalKeyPart(baseKey, si, parts.length);
          if (line.type === "dialogue") {
            const selected = voiceName(line.characterId);
            // 有效参数在此解析：每句标注优先，其次该音色绑定配置的全局值。
            // 解析后的值同时进缓存键与实际请求（runVoiceJob 把 job.speed/ttsEmotion 原样下发），
            // 两者天然同源——改全局语速/情绪/格式就必然换文件名。
            const globals = globalTtsParams(ttsConfigForJob(cfg, selected.ttsConfigId));
            const speed = typeof line.speed === "number" ? line.speed : globals.speed;
            const ttsEmotion = typeof line.ttsEmotion === "string" && line.ttsEmotion ? line.ttsEmotion : globals.emotion;
            jobs.push({
              key,
              file: voiceFileName(key, selected.voice, selected.ttsConfigId, text, speed, ttsEmotion, globals.format),
              text,
              voice: selected.voice,
              charId: line.characterId,
              ttsConfigId: selected.ttsConfigId,
              cloned: selected.cloned,
              speed,
              ttsEmotion,
              format: globals.format,
            });
          } else {
            // 旁白/独白：NarrationLine 无 speed/ttsEmotion 标注，用全局 TTS 默认值
            if (text.length > 200) {
              logger.info("voice", "旁白超长（快进易截断，建议拆句）", { key, len: text.length });
            }
            // 旁白的下发值同样是「全局配置」：缓存键必须一起用全局值，否则改语速后旁白音频照旧命中
            const globals = globalTtsParams(cfg);
            jobs.push({
              key,
              file: voiceFileName(key, narratorVoice, undefined, text, globals.speed, globals.emotion, globals.format),
              text,
              voice: narratorVoice,
              charId: "narrator",
              ttsConfigId: undefined,
              cloned: false,
              speed: globals.speed,
              ttsEmotion: globals.emotion,
              format: globals.format,
            });
          }
        });
      });
      // 分支选择台词（与渲染层的序号公式一致）：对话与旁白同样处理
      (scene.choices || []).forEach((choice, b) => {
        choice.lines.forEach((line, j) => {
          const baseKey = sceneVocalKey(chapter.chapter, scene.id, scene.lines.length + 1000 * (b + 1) + j);
          const parts = splitLineForSpeech(line.text);
          parts.forEach((text, si) => {
            const key = sceneVocalKeyPart(baseKey, si, parts.length);
            if (line.type === "dialogue") {
              const selected = voiceName(line.characterId);
              const globals = globalTtsParams(ttsConfigForJob(cfg, selected.ttsConfigId));
              const speed = typeof line.speed === "number" ? line.speed : globals.speed;
              const ttsEmotion = typeof line.ttsEmotion === "string" && line.ttsEmotion ? line.ttsEmotion : globals.emotion;
              jobs.push({
                key,
                file: voiceFileName(key, selected.voice, selected.ttsConfigId, text, speed, ttsEmotion, globals.format),
                text,
                voice: selected.voice,
                charId: line.characterId,
                ttsConfigId: selected.ttsConfigId,
                cloned: selected.cloned,
                speed,
                ttsEmotion,
                format: globals.format,
              });
            } else {
              const globals = globalTtsParams(cfg);
              jobs.push({
                key,
                file: voiceFileName(key, narratorVoice, undefined, text, globals.speed, globals.emotion, globals.format),
                text,
                voice: narratorVoice,
                charId: "narrator",
                ttsConfigId: undefined,
                cloned: false,
                speed: globals.speed,
                ttsEmotion: globals.emotion,
                format: globals.format,
              });
            }
          });
        });
      });
    }
  }
  return jobs;
}

/** 单句配音落盘上限（base64 字符数）。
 *
 *  #发现6：与抠图路径的 CUTOUT_MAX_INPUT_B64_BYTES（utils/webRuntime.ts）同一口径——
 *  厂商/中转线路把超规格音频原样返回时不能"照单全收"：它会进 assets.json、被组装进游戏包、
 *  在 Web 版被整段解码，把项目目录撑爆，而日志显示"生成成功"。
 *  24MB base64 ≈ 18MB 音频：单句台词（≤500 字，wav 也就几 MB）远远够用，只有异常响应会撞到。 */
export const MAX_VOICE_B64_BYTES = 24 * 1024 * 1024;

/** 配音载荷超限。单独成型是为了让它**不触发回退音色重试**：
 *  体积超限与音色无关，回退到默认音色只会再花一次钱拿到同样超限的响应。 */
export class VoicePayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoicePayloadTooLargeError";
  }
}

/** 执行单个配音任务（管线批处理与单句重配共用）。
 * isAborted 返回 true 时：不再发起新的合成请求、退避等待中直接放弃（已发出的请求仍会跑完）。 */
export async function runVoiceJob(
  cfg: ApiConfig,
  job: VoiceJob,
  cacheRoot: string,
  log: (ev: PipelineEvent) => void,
  force = false,
  isAborted?: () => boolean,
  /** B16：每次真正发起 TTS 合成请求时回调文本长度（按实际下发计费；中止/null 返回的任务不计入） */
  onSynthesis?: (chars: number) => void,
): Promise<string | null> {
  return executeVoiceJob({ cfg, job, cacheRoot, log, force, isAborted, onSynthesis, channels: new Map() });
}

interface VoiceExecution {
  cfg: ApiConfig;
  job: VoiceJob;
  cacheRoot: string;
  log: (ev: PipelineEvent) => void;
  force: boolean;
  isAborted?: () => boolean;
  onSynthesis?: (chars: number) => void;
  channels: Map<string, VoiceChannelState>;
}

async function executeVoiceJob({ cfg, job, cacheRoot, log, force, isAborted, onSynthesis, channels }: VoiceExecution): Promise<string | null> {
  const cacheDir = cacheDirFor(cacheRoot, "vocal");
  await tauri.mkdirAll(cacheDir);
  const jobConfig = job.ttsConfigId ? ttsConfigById(job.ttsConfigId) : cfg;
  if (!jobConfig) {
    // 不能 throw：单个任务的配置缺失不应打死整批（此前会冒泡中断整个批处理）
    log({ step: "配音", message: `配音失败（跳过）：声音 ${job.voice} 绑定的 TTS 配置不存在`, level: "warn", at: Date.now() });
    return null;
  }
  if (isAborted?.()) return null;
  let channel = channels.get(jobConfig.id);
  if (!channel) {
    channel = { invalidVoiceIds: new Set() };
    channels.set(jobConfig.id, channel);
  }
  const state = channel;
  const library = voiceLibraryFor(jobConfig);
  // #1139：空库直接跳过并给出可读提示，不发起任何合成请求（更不回退假音色 "default" 重试）。
  if (!library.length) {
    log({ step: "配音", message: "音色库为空，已跳过配音：请先在「API 配置 > TTS 配音 > 音色列表」中填写至少一个可用音色", level: "warn", at: Date.now() });
    return null;
  }
  if (!force) {
    const cached = await vocalHit(cacheDir, job.file);
    if (cached) return cached;
  }
  if (state.permanentFailure) return null;
  log({ step: "配音", message: `配音中：${job.voice} 「${job.text.slice(0, 20)}…」`, level: "info", at: Date.now() });
  const isMiniMax = jobConfig.adapter === "minimax-tts" || /minimaxi?\.com/i.test(jobConfig.baseUrl);
  const speak = async (voice: string): Promise<string | null> => {
    const dispatch = async () => {
      // 限速队列等待期间，其他任务可能已发现账号/音色不可用，出队时必须重新检查。
      if (isAborted?.() || state.permanentFailure || state.invalidVoiceIds.has(voice)) return null;
      onSynthesis?.(job.text.length);
      return ttsSpeech(jobConfig, job.text, voice, 120, { speed: job.speed, ttsEmotion: job.ttsEmotion });
    };
    // MiniMax 单次合成受 RPM 限制（免费 10 / 充值 20）：全局串行 + 最小间隔，避免并发打爆限流。
    // 其他 TTS 服务（OpenAI / 硅基流动等）不限速，保持并发。
    const res = isMiniMax
      ? await minimaxTtsThrottle(dispatch)
      : await dispatch();
    if (!res) return null;
    const ext = res.mime.includes("ogg") ? "ogg" : res.mime.includes("opus") ? "opus" : res.mime.includes("wav") ? "wav" : res.mime.includes("flac") ? "flac" : DEFAULT_TTS_FORMAT;
    // #1488：按本次实际使用的音色取文件名（回退音色不能占用原音色的缓存槽）
    const file = withVocalExt(actualVoiceFileName(job, voice), ext);
    const path = `${cacheDir}/${file}`;
    // 落盘前的体积闸门（#发现6）：超限**记失败项而不是成功**——写进去的就是"看起来生成成功"的坏产物
    if (res.dataB64.length > MAX_VOICE_B64_BYTES) {
      throw new VoicePayloadTooLargeError(
        `配音音频过大（${(res.dataB64.length / 1048576).toFixed(1)} MB，上限 ${MAX_VOICE_B64_BYTES / 1048576} MB），已拒绝落盘：${job.text.slice(0, 20)}…`,
      );
    }
    await tauri.writeFileBase64(path, res.dataB64);
    return path;
  };
  // 限流重试：1002 / rate limit 时等待退避后重试（最多 4 次，避免一次撞限就把整句跳过）。
  // 中止信号在每轮开始与退避等待后检查：点了停止就不再发起新的合成请求。
  const speakWithRetry = async (voice: string): Promise<string | null> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (isAborted?.() || state.permanentFailure) return null;
      if (attempt > 0) {
        // 退避：优先按厂商的 Retry-After，其次指数退避（5s → 10s → 20s，封顶 30s），
        // 再叠 ±30% jitter，避免并发任务在同一毫秒一起醒来再次撞墙。
        const hinted = retryAfterMsFromMessage(errMsg(lastError));
        const base = hinted ?? Math.min(30_000, 5_000 * 2 ** (attempt - 1));
        const backoff = Math.max(500, Math.round(base * (0.7 + Math.random() * 0.6)));
        log({
          step: "配音",
          message: `检测到限流，${(backoff / 1000).toFixed(1)}s 后重试（第 ${attempt} 次${hinted ? "，按厂商 Retry-After" : ""}）`,
          level: "warn",
          at: Date.now(),
        });
        await sleep(backoff);
        if (isAborted?.() || state.permanentFailure) return null;
      }
      try {
        return await speak(voice);
      } catch (e) {
        lastError = e;
        // 载荷超限与限流无关：重试只会再拿一份同样超限的响应，而且每次都要计费
        if (e instanceof VoicePayloadTooLargeError || isPermanentAccountFailure(errMsg(e))) throw e;
        if (!isRateLimitError(errMsg(e))) throw e;
        // 继续下一轮重试
      }
    }
    throw lastError;
  };
  const tried = new Set<string>();
  const replacement = (matchGender: boolean): string | undefined => {
    if (job.cloned) return undefined;
    const available = library.filter((voice) => !state.invalidVoiceIds.has(voice) && !tried.has(voice));
    const gender = voiceGenderOf(job.voice);
    return (matchGender ? pickVoiceForGender(available, gender === "male" || gender === "female" ? gender : undefined, job.charId) : undefined)
      ?? available[0];
  };
  let voice: string | undefined = state.invalidVoiceIds.has(job.voice) ? replacement(true) : job.voice;
  // 每句至多尝试原音色和一次替代；替代音色的失败也记录到同一通道，后续句子不再重复探测。
  for (let attempt = 0; voice && attempt < 2; attempt++) {
    const currentVoice = voice;
    tried.add(currentVoice);
    if (!force) {
      const cached = await vocalHit(cacheDir, actualVoiceFileName(job, currentVoice));
      if (cached) return cached;
    }
    try {
      const result = await speakWithRetry(currentVoice);
      if (result || !state.invalidVoiceIds.has(currentVoice)) return result;
      voice = replacement(true);
    } catch (e) {
      const failureText = errMsg(e);
      if (isPermanentAccountFailure(failureText)) {
        if (!state.permanentFailure) {
          state.permanentFailure = failureText.slice(0, 200);
          log({ step: "配音", message: `TTS 线路「${jobConfig.name}」已停止：账号级错误，后续句子记入失败列表 —— ${state.permanentFailure}`, level: "error", at: Date.now() });
        }
        return null;
      }
      const unknownVoice = isUnknownVoiceError(failureText);
      if (unknownVoice && !state.invalidVoiceIds.has(currentVoice)) {
        state.invalidVoiceIds.add(currentVoice);
        log({ step: "配音", message: `音色「${currentVoice}」在当前线路不存在，本批次已停用：${failureText.slice(0, 80)}`, level: "warn", at: Date.now() });
      }
      const nextVoice = e instanceof VoicePayloadTooLargeError ? undefined : replacement(unknownVoice);
      if (!nextVoice || attempt === 1) {
        log({ step: "配音", message: `配音失败（跳过）：${failureText.slice(0, 120)}`, level: "warn", at: Date.now() });
        return null;
      }
      log({ step: "配音", message: `音色 ${currentVoice} 失败，改派 ${nextVoice} 重试：${failureText.slice(0, 100)}`, level: "warn", at: Date.now() });
      voice = nextVoice;
    }
  }
  return null;
}

export async function generateVoice(
  cfg: ApiConfig,
  chapters: ChapterScript[],
  characters: CharacterCard[],
  cacheRoot: string,
  log: (ev: PipelineEvent) => void,
  concurrency = 3,
  force = false,
  isAborted?: () => boolean,
  chapterIndexes?: Set<number>,
): Promise<{ vocal: Record<string, string>; failed: FailedTask[]; chars: number }> {
  const vocal: Record<string, string> = {};
  const failed: FailedTask[] = [];
  await tauri.mkdirAll(cacheDirFor(cacheRoot, "vocal"));
  logger.info("voice", "开始生成配音", { characters: characters.length, concurrency, force, chapterScope: chapterIndexes ? chapterIndexes.size : "all" });

  const jobs = buildVoiceJobs(cfg, chapters, characters, chapterIndexes);
  const channels = new Map<string, VoiceChannelState>();
  // 静默预分区：缓存命中的句子直接记入结果，不走合成/进度链路。
  // 解决"点一次配音重配，全书 N 句挨个走一遍进度"——命中只是本地文件存在性检查，不产生 TTS 调用。
  // force（整批重配）时跳过检查，全部合成。
  // 孤儿认领：exact 文件名对不上时，按音色＋文本哈希找内容相同的文件（重分章/重提换 key 后免费找回）。
  const pending: VoiceJob[] = [];
  let relinked = 0;
  if (!force) {
    const vocalCacheDir = cacheDirFor(cacheRoot, "vocal");
    let contentIndex: Map<string, string> | null = null;
    for (const job of jobs) {
      let hit: string | null = null;
      try {
        hit = await vocalHit(vocalCacheDir, job.file);
      } catch {
        hit = null;
      }
      if (hit) {
        vocal[job.key] = hit;
      } else {
        if (!contentIndex) {
          contentIndex = await buildVocalContentIndex(vocalCacheDir).catch(() => new Map<string, string>());
        }
        const parts = splitVocalFileName(job.file);
        const found = parts ? contentIndex.get(`${parts.fp}_${parts.hash}`) : undefined;
        if (found) {
          vocal[job.key] = found;
          relinked++;
        } else {
          pending.push(job);
        }
      }
    }
  } else {
    pending.push(...jobs);
  }
  const cachedCount = jobs.length - pending.length;
  if (jobs.length > 0 && pending.length === 0) {
    log({ step: "配音", message: `配音阶段完成：${jobs.length} 句全部命中缓存，无需合成（0 计费）`, level: "success", at: Date.now() });
  } else if (cachedCount > 0) {
    log({
      step: "配音",
      message: `缓存复用 ${cachedCount} 句${relinked > 0 ? `（其中 ${relinked} 句为孤儿语音认领：key 变化但内容一致，0 计费）` : ""}，实际合成 ${pending.length} 句…`,
      level: "info",
      at: Date.now(),
    });
  }
  const total = pending.length;
  let done = 0;
  const emitProgress = (job: VoiceJob): void => {
    done++;
    const label = `${job.voice}「${job.text.slice(0, 12)}…」`;
    log({
      step: "配音",
      message: `进度 ${done}/${total}：${label}`,
      level: "info",
      at: Date.now(),
      progress: { done, total, label },
    });
  };

  let idx = 0;
  // B16：费用按「实际发起合成」的文本长度累计（旧实现按全部 pending 上限预估，中止后未派发的句子也被计费）
  let synthChars = 0;
  const runner = async () => {
    while (idx < pending.length) {
      if (isAborted?.()) return;
      const job = pending[idx++];
      const path = await executeVoiceJob({
        cfg, job, cacheRoot, log, force, isAborted, channels,
        onSynthesis: (n) => { synthChars += n; },
      });
      // 中止且本任务未产出：不计进度、不上屏（与 images 的「已中止且本任务未产出」同口径）。
      // 旧实现先 emitProgress 再判中止，于是点停止后进度条还会前进、日志还会打出
      // 从未合成过的句子的「进度 N/M」。
      if (!path && isAborted?.()) return;
      emitProgress(job);
      if (path) {
        vocal[job.key] = path;
      } else {
        failed.push({
          id: `vocal_${job.key}`,
          kind: "tts",
          step: "配音",
          message: `台词配音失败：${job.voice}「${job.text.slice(0, 30)}…」`,
          at: Date.now(),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  const stoppedChannels = [...channels.values()].filter((channel) => channel.permanentFailure).length;
  if (stoppedChannels) {
    log({
      step: "配音",
      message: `配音阶段结束：${stoppedChannels} 条线路因账号级错误停止，未完成台词均已记入失败列表；修复线路后重跑可补全缺失配音。`,
      level: "error",
      at: Date.now(),
    });
  }
  // 实字计费：只统计实际下发 TTS 的文本（缓存命中不发请求不计费；中止后未派发的任务也不计）
  const chars = synthChars;
  logger.info("voice", "配音生成完成", { total: jobs.length, success: Object.keys(vocal).length, failed: failed.length, chars });
  return { vocal, failed, chars };
}

/** 配音产物结构修复（“补全缺失语音”）：
 * 按当前剧本逐句核对「剧本 → assets.json 映射 → 磁盘音频」三者一致——
 * - 无映射的句子：重新合成
 * - 文件名与内容哈希不符（旧文本时代残留）或旧命名规则的句子：重新合成并替换
 * - 结束后清理 vocal 缓存里不再被任何映射引用的孤儿文件（v_* 前缀），结构归位
 * 图片/背景等其它产物不受影响。返回统计。 */
export async function repairVoiceAssets(
  cfg: ApiConfig,
  chapters: ChapterScript[],
  characters: CharacterCard[],
  outputDir: string,
  log: (ev: PipelineEvent) => void,
  concurrency = 3,
  isAborted?: () => boolean,
): Promise<{ total: number; fixed: number; failed: number; purged: number; kept: number; relinked: number; aborted: boolean }> {
  const cacheRoot = `${outputDir.replace(/[\\/]+$/, "")}/.novel2vn/cache`;
  const cacheDir = cacheDirFor(cacheRoot, "vocal");
  await tauri.mkdirAll(cacheDir);
  const jobs = buildVoiceJobs(cfg, chapters, characters);
  const assets = await readAssetMap(outputDir);
  const baseNameNoExt = (p: string): string => (p.split(/[\\/]/).pop() || "").replace(/\.[^.]+$/, "").toLowerCase();
  // 预判需要重配的句子：无映射 / 映射文件名 ≠ 期望内容寻址文件名（内容哈希或命名规则不符）/ 映射指向的文件已不存在
  // 孤儿认领优先：内容一致（同音色同文本）的旧文件直接改映射指过去，不花钱重配
  const need: VoiceJob[] = [];
  let relinked = 0;
  let contentIndex: Map<string, string> | null = null;
  const relinkedPairs: Array<{ key: string; path: string }> = [];
  for (const job of jobs) {
    if (isAborted?.()) {
      log({ step: "配音", message: "补全缺失/错配语音已中断（检查阶段，未开始重配）", level: "warn", at: Date.now() });
      return { total: jobs.length, fixed: 0, failed: 0, purged: 0, kept: 0, relinked, aborted: true };
    }
    const entry = assets.vocal[job.key];
    const entryOk = !!entry
      && baseNameNoExt(entry) === baseNameNoExt(job.file)
      && (await tauri.pathExists(entry).catch(() => false));
    if (entryOk) continue;
    if (!contentIndex) {
      contentIndex = await buildVocalContentIndex(cacheDir).catch(() => new Map<string, string>());
    }
    const parts = splitVocalFileName(job.file);
    const found = parts ? contentIndex.get(`${parts.fp}_${parts.hash}`) : undefined;
    if (found && (await tauri.pathExists(found).catch(() => false))) {
      // 先收集、循环后一次写映射：逐句 updateAssetMap 是整文件读改写，N 句认领即 N 次全量写
      relinkedPairs.push({ key: job.key, path: found });
      relinked++;
      continue;
    }
    need.push(job);
  }
  // 预检循环是串行的，批量写一次即可（worker 里的并发合并链在此之后，照样可见）
  if (relinkedPairs.length) {
    await updateAssetMap(outputDir, (map) => {
      for (const r of relinkedPairs) map.vocal[r.key] = r.path;
    }).catch(() => {});
  }
  log({
    step: "配音",
    message: `配音结构检查：共 ${jobs.length} 句，${jobs.length - need.length - relinked} 句健康，${relinked} 句孤儿认领（0 计费），${need.length} 句缺失/错配需重配`,
    level: "info",
    at: Date.now(),
  });
  const total = jobs.length;
  let fixed = 0;
  let failed = 0;
  let idx = 0;
  let mergeChain: Promise<void> = Promise.resolve();
  // 本轮新写入的文件：映射合并失败时也不能在随后的孤儿清理里被删掉（付费产物，可被下次内容索引认领）
  const freshFiles = new Set<string>();
  const channels = new Map<string, VoiceChannelState>();
  const worker = async (): Promise<void> => {
    while (idx < need.length) {
      if (isAborted?.()) return;
      const job = need[idx++];
      const path = await executeVoiceJob({ cfg, job, cacheRoot, log, force: false, isAborted, channels });
      if (path) {
        fixed++;
        freshFiles.add((path.split(/[\\/]/).pop() || "").toLowerCase());
        // 串行合并防并发写丢（与 regenerate 流程一致）；catch 防止单次写失败毒化整条链
        mergeChain = mergeChain
          .then(() => updateAssetMap(outputDir, (map) => { map.vocal[job.key] = path; }))
          .catch((e) => {
            log({ step: "配音", message: `配音映射合并失败（该句未入映射，可重新补配）：${String(e).slice(0, 120)}`, level: "warn", at: Date.now() });
          });
        await mergeChain;
        log({
          step: "配音",
          message: `进度 ${fixed}/${need.length}：已重配「${job.text.slice(0, 18)}…」`,
          level: "info",
          at: Date.now(),
        });
      } else if (isAborted?.()) {
        return;
      } else {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, need.length)) }, () => worker()));
  const aborted = isAborted?.() === true;
  // 结构归位：把缓存中不再被 assets.json 引用的孤儿语音移入回收目录（已中断则不清理，避免半套状态）。
  // B86：旧实现直接删除——旧命名/无法解析的 v_* 文件会被当孤儿误删（付费产物永久丢失）；
  // 改为移入 .novel2vn/trash/，可从磁盘找回或用内容索引重新认领，不再直接销毁。
  let purged = 0;
  if (!aborted) {
    const finalAssets = await readAssetMap(outputDir);
    const referenced = new Set<string>();
    for (const p of Object.values(finalAssets.vocal)) referenced.add((p.split(/[\\/]/).pop() || "").toLowerCase());
    const trashDir = `${outputDir.replace(/[\\/]+$/, "")}/.novel2vn/trash`;
    try {
      const entries = await tauri.listDir(cacheDir);
      for (const e of entries) {
        if (e.isDir || !/^v_/i.test(e.name)) continue;
        // 不回收本轮刚生成的文件：映射写失败只记 warn，但文件是付费产物，删掉会进入「生成→写失败→删除→再生成」循环
        if (referenced.has(e.name.toLowerCase()) || freshFiles.has(e.name.toLowerCase())) continue;
        try {
          await moveToRecovery(e.path, trashDir);
          purged++;
        } catch (moveError) {
          // 回收失败（权限/跨盘）绝不退回删除：付费产物宁可留着，仅告警
          logger.warn("voice", "孤儿语音移入回收目录失败，已保留原文件", {
            file: e.name,
            error: errMsg(moveError),
          });
        }
      }
    } catch {
      /* 目录不存在等 */
    }
  }
  log({
    step: "配音",
    message: aborted
      ? `配音结构修复已中断：孤儿认领 ${relinked} 句，重配 ${fixed} 句，失败 ${failed}（孤儿文件未清理）`
      : purged
        ? `配音结构修复完成：孤儿认领 ${relinked} 句，重配 ${fixed} 句，失败 ${failed}，孤儿文件 ${purged} 个已移入回收目录`
        : `配音结构修复完成：孤儿认领 ${relinked} 句，重配 ${fixed} 句，失败 ${failed}（无需清理孤儿文件）`,
    level: aborted ? "warn" : fixed ? "success" : "info",
    at: Date.now(),
  });
  return { total, fixed, failed, purged, kept: total - need.length - relinked, relinked, aborted };
}

/* ==================== 图片小说配音（#1140：复用主管线 TTS 管线，按台词行出音频） ==================== */

/** generateVoice 的 FailedTask → 图片小说失败清单条目（纯函数）。
 * id 已是 `vocal_<台词key>` 形态：key 原样保留（与 assets.vocal 键对应，便于重试定位），label 取台词 key。 */
export function toImageStoryVoiceFailedItem(f: FailedTask): { key: string; label: string; message: string } {
  const lineKey = f.id.startsWith("vocal_") ? f.id.slice("vocal_".length) : f.id;
  return { key: f.id, label: `配音 ${lineKey}`, message: f.message };
}

/** 按当前剧本剪枝过期配音映射（纯函数，就地删除，返回被删 key）。
 * 保留集合与 buildVoiceJobs 的 key 公式同源（vocalKeysForChapters，含长台词 _pN 分段与分支台词），
 * 重分章/改剧本后调用，避免 game/vocal 里堆积过期音频。 */
export function pruneStaleImageStoryVocal(vocal: Record<string, string>, chapters: ChapterScript[]): string[] {
  const keep = new Set(vocalKeysForChapters(chapters));
  const removed: string[] = [];
  for (const key of Object.keys(vocal)) {
    if (!keep.has(key)) {
      delete vocal[key];
      removed.push(key);
    }
  }
  return removed;
}
