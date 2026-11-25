<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount, type ComponentPublicInstance } from "vue";
import type { CharacterCard, ExtractionResult } from "../core/types";
import { activeConfig, configState, voiceLibraryFor } from "../stores/config";
import { tauri, isTauri, blessParentDir } from "../utils/tauri";
import { vfsWriteFileBase64 } from "../utils/vfsWeb";
import { projectState } from "../stores/project";
import { saveEditedCards, shouldBlockCardSave, shouldBlockRecordingStart } from "../core/cards";
import { chapterCharacterIds } from "../core/images";
import { open } from "@tauri-apps/plugin-dialog";
import { errMsg } from "../utils/errors";
import { fileToBase64 } from "../utils/file";
import { recognizeCharacter } from "../core/recognize";
import { visualBiblePath } from "../core/visualBible";
import { configIsUsable } from "../api/providers";
import { t } from "../i18n";
import { createMiniMaxVoiceProfile, importVoiceProfile } from "../core/voiceProfiles";
import { aiAssignVoices } from "../core/voiceCast";
import { minimaxVoiceLabel, voiceGenderOf } from "../core/minimaxVoices";
import { useGenerateController } from "../stores/generate";
import { confirmDialog, promptDialog } from "../composables/useConfirmDialog";
import Disclosure from "./Disclosure.vue";
import { shallowCopyCards, cardsSignature, cardsSyncDecision } from "./editCardsSync";
import { detachSystemAudioTrack, shouldEndRecordingOnTrackEnded } from "./editCardsRecording";

const props = defineProps<{ cards: ExtractionResult }>();
const emit = defineEmits<{ saved: [cards: ExtractionResult] }>();

// 运行态：卡片保存/识别与管线并发会互相覆盖，操作前必须确认没有在跑的任务
const { busy: pipelineBusy, assetBusy, queueRunning } = useGenerateController();

/* ==================== 卡片本地副本 / 变更检测（F1 + F10） ====================
 * 两件事必须一起改，它们互为前提：
 *
 * 1) 深拷贝改浅拷贝：旧实现 `JSON.parse(JSON.stringify(props.cards))` 是**真实的数据复制**，
 *    而卡片里的 referenceImage 是内联 base64（单张可达数 MB），于是同一份 base64 在
 *    projectState.lastResult.cards（reactive）与 local（reactive）各存一份，面板打开期间
 *    常驻内存翻倍。
 *
 * 2) 整份 JSON.stringify 比对改「字段级签名」：旧实现每次 watch 触发都要对两份完整卡片
 *    （含全部 base64）做 stringify，输入时每次按键都跑一遍，主线程明显卡顿。
 *
 * 签名里对 referenceImage 只取长度、绝不取内容：既能发现"参考图被换/被清"这类真实外部变更，
 * 又不会把几 MB 的 base64 拉进字符串比较。
 */
/* 同步判定的纯函数（浅拷贝 / 字段级签名 / cardsSyncDecision）已抽到 ./editCardsSync.ts ——
 * 它们原先写在本 `<script setup>` 里并被 `export`，而 script setup **不允许 ES module 导出**，
 * dev server 与 vite build 会直接报错（vue-tsc 与单测都不编译 .vue，所以当时测试全绿）。
 * 抽成 .ts 后组件与单测 import 同一份实现，测试不再依赖"同名镜像副本"。 */

const local = ref<ExtractionResult>(shallowCopyCards(props.cards));
const savedMsg = ref("");
/** 提示级别：失败类消息（保存失败/识别失败/创建声音失败等）必须用错误色，不能一律绿色 */
const savedMsgLevel = ref<"ok" | "err">("ok");
function setSavedMsg(msg: string, level: "ok" | "err" = "ok"): void {
  savedMsg.value = msg;
  savedMsgLevel.value = level;
}
/**
 * 角色出场章节数（已有剧本时才算得出）：帮用户判断哪些角色是「没什么用的」，
 * 从而在「图片档位」里把它们设成路人档（默认立绘 + 1 张表情）。
 * 只读展示 + 一键建议，**不参与生成**——档位始终由角色卡上的字段决定（见 core/figureBudget.ts）。
 */
const screenChapters = computed<Map<string, number>>(() => {
  const counts = new Map<string, number>();
  for (const chapter of projectState.lastResult?.chapters ?? []) {
    for (const id of chapterCharacterIds(chapter)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
});
/** 建议设为路人档的角色：已标 NPC + 有剧本佐证只出场 ≤1 章 + 当前不是路人档 */
const cameoSuggestions = computed(() =>
  local.value.characters.filter((c) => {
    const n = screenChapters.value.get(c.id);
    return c.isNpc === true && n !== undefined && n <= 1 && c.figureTier !== "cameo";
  }),
);
function applyCameoTier(): void {
  const targets = cameoSuggestions.value;
  if (!targets.length) return;
  for (const c of targets) c.figureTier = "cameo";
  setSavedMsg(t("已把 {n} 个角色标为「路人」档（默认立绘 + 1 张表情），保存后生效", { n: targets.length }));
}

const refImgInput = ref<HTMLInputElement | null>(null);
// v-for 内用字符串 ref 会得到元素数组，ref.value.click() 必然失效；函数 ref 只记录最后挂载的输入框即可
// （点击哪个输入框都会读 refImgTarget，因此不需要区分具体是哪一个）
function bindRefImgInput(el: Element | ComponentPublicInstance | null): void {
  if (el instanceof HTMLInputElement) refImgInput.value = el;
}
const refImgTarget = ref<CharacterCard | null>(null);
const busy = ref(false);
const openChar = ref<string | null>(null);
const openItem = ref<string | null>(null);
const openScene = ref<string | null>(null);
// #799 世界观卡折叠态（只读展示段自用，不碰角色/物品/场景逻辑）
const openLore = ref<string | null>(null);
const charRecognizing = ref<string | null>(null);
const voiceFileInput = ref<HTMLInputElement | null>(null);
const voiceFileTarget = ref<CharacterCard | null>(null);
const voiceBusy = ref<string | null>(null);
const invalidateScript = ref(false);
const recordingChar = ref<string | null>(null);
const recorderRef = ref<MediaRecorder | null>(null);
const recordStreamRef = ref<MediaStream | null>(null);
/** F3：getDisplayMedia 的原始流（含视频轨）。必须单独持有：音频轨进了 recordStreamRef，
 *  视频轨只在这里，否则 stopRecordingNow 停不到它，屏幕采集会一直持续。 */
const recordSourceStreamRef = ref<MediaStream | null>(null);
const recordChunksRef = ref<Blob[]>([]);
const recordingSec = ref(0);
let recordTimer: number | undefined;

async function recognizeChar(c: CharacterCard): Promise<void> {
  if (!c.referenceImage && !c.referenceImagePath) {
    setSavedMsg(t("请先为该角色设置参考图（从素材库选择或上传）"), "err");
    return;
  }
  const cfg = activeConfig("vision");
  if (!configIsUsable(cfg, "vision")) {
    setSavedMsg(t("图像识别 API 未配置或不可用，请先在「API 配置」页配置"), "err");
    return;
  }
  if (!(await confirmDialog({ title: t("将调用图像识别 API 生成「{name}」的设定与提示词（计费）。继续吗？", { name: c.name }), tone: "primary" }))) return;
  charRecognizing.value = c.id;
  setSavedMsg("");
  try {
    const image = c.referenceImage ?? await tauri.readFileBase64(visualBiblePath(projectState.outputDir, c.referenceImagePath!));
    const r = await recognizeCharacter(cfg, image);
    if (r.name) c.name = r.name;
    if (r.appearance) c.appearance = r.appearance;
    if (r.clothing) c.clothing = r.clothing;
    if (r.personality) c.personality = r.personality;
    if (r.voiceDesc) c.voiceDesc = r.voiceDesc;
    if (r.imagePrompt) c.imagePrompt = r.imagePrompt;
    if (r.threeViewPrompt) c.threeViewPrompt = r.threeViewPrompt;
    setSavedMsg(t("已根据参考图识别「{name}」的设定与提示词，确认后点「保存卡片」", { name: c.name }));
  } catch (e) {
    setSavedMsg(t("识别失败：{error}", { error: errMsg(e) }), "err");
  } finally {
    charRecognizing.value = null;
  }
}

// 父组件卡片更新（重新生成后）时同步刷新本地副本
// 1408：视觉守门面板用 splice 原位替换 characters 元素（数组引用不变），
// 浅 watch 感知不到，卡片页显示旧 prompt，点保存还会把新描述覆盖回旧值。加 deep。
//
// 但 deep watch 无法区分「外部改了 props」与「用户正在改 local」，会直接把用户尚未保存的
// 卡片编辑整份覆盖掉（setSavedMsg("") 还会顺手抹掉「未保存」提示）。
// 主因——视觉守门面板与卡片同 tab 同时挂载、守门的 in-place splice 触发本 watcher——已由
// 拆成独立 tab 消除；这里保留「签名比对」作为兜底：只要 local 与上次同步的签名不一致，
// 就认定用户改过，此时不动 local，只更新基线并提示。
//
// F1 修复：基线必须用**签名**而不是挂载时的 JSON 快照，而且保存成功后要主动同步基线。
// 旧实现的问题：保存 → emit("saved", local.value) → 父组件把 props.cards 换成等价的新对象
// （stores/generate.ts: projectState.lastResult.cards = cards）→ 引用变化必然触发本 watcher
// → 拿"刚保存的内容"和"挂载时的旧内容"比 → 必然不同 → 走进冲突分支，用 err 级别（红色）
// 覆盖掉刚刚的「已保存」提示。用户会以为保存失败（磁盘上其实已经写成功）。
let lastSyncedSig = cardsSignature(props.cards);
/** 保存成功后调用：把基线对齐到当前本地内容，使父组件回写不再被误判为"外部冲突" */
function markSynced(): void {
  lastSyncedSig = cardsSignature(local.value);
}
watch(
  () => props.cards,
  () => {
    const decision = cardsSyncDecision(props.cards, local.value, lastSyncedSig);
    if (decision.action === "conflict") {
      // 有未保存编辑：保留用户改动，只更新基线，避免下次再被误判为「已同步」。
      // 提示用户自行决定是否用新数据覆盖（重新生成后保存仍以 local 为准）。
      lastSyncedSig = decision.sig;
      setSavedMsg(t("卡片有未保存的修改：已保留你的编辑，重新生成的结果需点「保存」才会覆盖"), "err");
      return;
    }
    local.value = shallowCopyCards(props.cards);
    lastSyncedSig = decision.sig;
    setSavedMsg("");
  },
  { deep: true },
);

const voices = computed(() => voiceLibraryFor(activeConfig("tts")));
const voiceProfiles = computed(() => configState.voiceProfiles.filter((profile) => profile.status === "ready"));

/** 预设音色下拉项：官方音色显示中文名，克隆/设计音色标注来源 */
const voiceOptions = computed(() => {
  const ttsCfg = activeConfig("tts");
  const isMiniMax = !!ttsCfg && (ttsCfg.adapter === "minimax-tts" || /minimaxi?\.com/i.test(ttsCfg.baseUrl));
  return voices.value.map((id) => ({
    id,
    label: isMiniMax ? `${minimaxVoiceLabel(id)}（${id}）` : id,
  }));
});

/** 按性别过滤音色：female 角色只显示女声音色，male 只显示男声；无法判别的显示全部 */
function voiceOptionsForGender(card: CharacterCard): typeof voiceOptions.value {
  if (card.gender !== "female" && card.gender !== "male") return voiceOptions.value;
  return voiceOptions.value.filter((v) => voiceGenderOf(v.id) === card.gender);
}

async function importCharacterVoice(card: CharacterCard): Promise<void> {
  const config = activeConfig("tts");
  if (!config) { setSavedMsg(t("请先配置 TTS"), "err"); return; }
  // #1483：原实现用 window.prompt 取 voice_id，但 Tauri 在 macOS 上走 WKWebView，
  // 未实现 window.prompt（返回 null 且不弹窗），点「导入克隆声音」毫无反应。
  // 改用应用内无障碍输入弹层（四语言、可键盘操作、Esc 取消）。
  const voiceId = await promptDialog({
    title: t("粘贴 MiniMax voice_id"),
    placeholder: "MiniMax voice_id",
    message: t("在 MiniMax 控制台复制克隆音色 id 后粘贴到这里。"),
  });
  if (!voiceId) return;
  try {
    const profile = await importVoiceProfile({ name: `${card.name} 声音`, configId: config.id, voiceId });
    card.voiceProfileId = profile.id;
    card.voiceName = undefined;
    setSavedMsg(t("已绑定克隆声音：{name}", { name: profile.name }));
  } catch (error) { setSavedMsg(t("导入声音失败：{error}", { error: errMsg(error) }), "err"); }
}

async function chooseVoiceReference(card: CharacterCard): Promise<void> {
  if (!isTauri()) { voiceFileTarget.value = card; voiceFileInput.value?.click(); return; }
  const picked = await open({ multiple: false, filters: [{ name: t("参考声音"), extensions: ["wav", "mp3", "m4a", "ogg", "flac"] }] });
  if (typeof picked === "string") {
    // #1520：先登记所选文件所在目录（与导入/追加路径同一套白名单授权）。否则位于工作目录/
    // 临时目录/家目录之外的位置（D 盘、移动硬盘、网络盘）会被 resolve_safe_path 直接拒绝。
    await blessParentDir(picked);
    await createVoiceFromPath(card, picked);
  }
}

function audioMime(fileName: string): string {
  const extension = fileName.split(".").pop()?.toLowerCase();
  return ({ mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac", wav: "audio/wav" } as Record<string, string>)[extension ?? ""] || "application/octet-stream";
}

async function createVoiceFromPath(card: CharacterCard, path: string): Promise<void> {
  const config = activeConfig("tts");
  if (!config) { setSavedMsg(t("请先配置 TTS"), "err"); return; }
  if (!(await confirmDialog({ title: t("我确认拥有该参考声音的使用授权，且允许将其上传到所选供应商。"), tone: "primary" }))) return;
  voiceBusy.value = card.id;
  try {
    const audioB64 = await tauri.readFileBase64(path);
    const fileName = path.split(/[\\/]/).pop() || "voice.wav";
    const profile = await createMiniMaxVoiceProfile({ name: `${card.name} 声音`, configId: config.id, fileName, mime: audioMime(fileName), audioB64, consent: true });
    card.voiceProfileId = profile.id; card.voiceName = undefined;
    setSavedMsg(t("已创建并绑定克隆声音：{name}", { name: profile.name }));
  } catch (error) { setSavedMsg(t("创建声音失败：{error}", { error: errMsg(error) }), "err"); }
  finally { voiceBusy.value = null; }
}

async function onVoiceFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0]; input.value = "";
  const card = voiceFileTarget.value; voiceFileTarget.value = null;
  if (!file || !card) return;
  if (file.size > 12 * 1024 * 1024) { setSavedMsg(t("参考音频不能超过 12MB"), "err"); return; }
  const audioB64 = await fileToBase64(file, t("文件读取失败"));
  const config = activeConfig("tts");
  if (!config || !(await confirmDialog({ title: t("我确认拥有该参考声音的使用授权，且允许将其上传到所选供应商。"), tone: "primary" }))) return;
  voiceBusy.value = card.id;
  try {
    const profile = await createMiniMaxVoiceProfile({ name: `${card.name} 声音`, configId: config.id, fileName: file.name, mime: file.type || "audio/mpeg", audioB64, consent: true });
    card.voiceProfileId = profile.id; card.voiceName = undefined; setSavedMsg(t("已创建并绑定克隆声音：{name}", { name: profile.name }));
  } catch (error) { setSavedMsg(t("创建声音失败：{error}", { error: errMsg(error) }), "err"); }
  finally { voiceBusy.value = null; }
}

/** 停止当前录音，释放媒体流与计时器（并清空引用，避免残留 inactive 实例被下一轮复用） */
function stopRecordingNow(): void {
  if (recordTimer !== undefined) { window.clearInterval(recordTimer); recordTimer = undefined; }
  // 先把 recorder 置为 inactive 再停轨：MediaStreamTrack.stop() 会同步派发 ended，
  // 而 onRecordTrackEnded 的判据是 recorder.state === "recording"——不先置空的话，
  // 取消/停止录音时这条 ended 会把「已取消录音」之类的提示覆盖成"系统共享已结束"。
  if (recorderRef.value && recorderRef.value.state !== "inactive") {
    try { recorderRef.value.stop(); } catch { /* 已停止 */ }
  }
  recorderRef.value = null;
  for (const stream of [recordSourceStreamRef.value, recordStreamRef.value]) {
    if (!stream) continue;
    for (const track of stream.getTracks()) {
      track.removeEventListener?.("ended", onRecordTrackEnded);
    }
  }
  recordStreamRef.value?.getTracks().forEach((track) => track.stop());
  recordStreamRef.value = null;
  // F3：原始 getDisplayMedia 流单独持有——它的视频轨不在 recordStreamRef（那里只有音频轨），
  // 只停 audioOnly 会留下一条一直在采集屏幕的视频轨（系统共享指示灯常亮 + 隐私 + CPU）。
  stopAllTracks(recordSourceStreamRef.value);
  recordSourceStreamRef.value = null;
}

/** 停掉一个媒体流的全部轨道（video 与 audio 都要停：getDisplayMedia 返回的是两轨） */
function stopAllTracks(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

/* detachSystemAudioTrack / shouldEndRecordingOnTrackEnded 已抽到 ./editCardsRecording.ts ——
 * 原先写在本 `<script setup>` 里并被 `export`，而 script setup 不允许 ES module 导出
 * （dev server 与 vite build 会直接报错；vue-tsc 与单测都不编译 .vue，所以当时测试全绿）。 */

/** 停止录音并等待 MediaRecorder 收尾：stop() 的最后一个 dataavailable 是异步派发的，
 *  立即读取 chunks 会拿到空数组（表现为「未录制到音频」，录音克隆功能实际不可用）。 */
function stopRecordingAndWait(recorder: MediaRecorder): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => resolve();
    recorder.addEventListener("stop", finish, { once: true });
    recorder.addEventListener("error", finish, { once: true });
    if (recorder.state !== "inactive") {
      try { recorder.stop(); } catch { finish(); }
    } else {
      finish();
    }
  });
}

/* shouldEndRecordingOnTrackEnded 见 ./editCardsRecording.ts（同上一处：script setup 不能 export） */

function onRecordTrackEnded(): void {
  if (!shouldEndRecordingOnTrackEnded({ recordingChar: recordingChar.value, recorderState: recorderRef.value?.state ?? null })) return;
  if (recordTimer !== undefined) { window.clearInterval(recordTimer); recordTimer = undefined; }
  // 采集已结束，两条轨都停掉（幂等：已 ended 的轨再 stop 是空操作）
  stopAllTracks(recordSourceStreamRef.value);
  stopAllTracks(recordStreamRef.value);
  recordSourceStreamRef.value = null;
  setSavedMsg(t("系统共享已结束（录音已停止计时）：可点「停止并克隆」使用已录到的音频，或点「取消」放弃"));
}

/** 播放视频时点击录音：捕获系统正在播放的声音（共享屏幕/窗口音频），用于生成克隆音色 */
async function startSystemAudioRecording(card: CharacterCard): Promise<void> {
  const config = activeConfig("tts");
  if (!config) { setSavedMsg(t("请先配置 TTS"), "err"); return; }
  // 1401：录音互斥——已有进行中的录音/残留资源时直接拒绝，避免旧音频流泄漏、
  // 双计时器叠加、参考音频混片（此前直接覆盖引用，旧 getDisplayMedia 轨道无人持有，
  // 系统录音指示常亮且界面无入口可停）。
  if (shouldBlockRecordingStart({
    recordingChar: recordingChar.value,
    hasRecorder: recorderRef.value !== null,
    hasStream: recordStreamRef.value !== null,
    hasTimer: recordTimer !== undefined,
  })) {
    setSavedMsg(t("已有录音在进行，请先停止或取消当前录音"), "err");
    return;
  }
  if (!(await confirmDialog({ title: t("我将捕获系统正在播放的声音（会弹出选择共享屏幕/窗口的提示，请勾选「分享音频」）。我确认拥有该声音的使用授权。"), tone: "primary" }))) return;
  try {
    // 捕获系统音频：getDisplayMedia 的 audio 轨道（Chrome/Edge/WebView2 支持）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stream = await (navigator.mediaDevices as any).getDisplayMedia({
      video: { width: 320, height: 240 },
      audio: true,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) {
      stream.getTracks().forEach((track: MediaStreamTrack) => track.stop());
      throw new Error(t("未捕获到系统音频（请在选择共享内容时勾选「分享音频」）"));
    }
    // 只要音频轨；视频轨仅供满足捕获要求，立即停止（F3：这里此前只搬了 audio 轨，
    // 视频轨再无人持有 → 永不停止，屏幕一直在被采集）
    const { audioOnly, videoTrack } = detachSystemAudioTrack(stream);
    // 原始流也留一份引用：异常路径与组件卸载时统一由 stopRecordingNow 停全部轨道
    recordSourceStreamRef.value = stream;
    recordStreamRef.value = audioOnly;
    recordChunksRef.value = [];
    recordingChar.value = card.id;
    recordingSec.value = 0;
    const recorder = new MediaRecorder(audioOnly);
    recorderRef.value = recorder;
    recorder.ondataavailable = (ev) => { if (ev.data.size) recordChunksRef.value.push(ev.data); };
    recorder.start();
    // F3：用户在系统/浏览器自带的「停止共享」上结束采集时，音视频轨会一起 ended。
    // 此前没有任何 onended 处理：界面仍显示"正在录音"、计时器一直加，用户只能手点「取消」。
    // 这里同步结束录音状态（不自动克隆：分片可能不足 10 秒，交给用户决定）。
    videoTrack?.addEventListener("ended", onRecordTrackEnded);
    audioTrack.addEventListener("ended", onRecordTrackEnded);
    // 1401：赋值前先清旧 interval（防御性，避免残留计时器与新计时器叠加导致秒数双倍跳）。
    if (recordTimer !== undefined) { window.clearInterval(recordTimer); recordTimer = undefined; }
    recordTimer = window.setInterval(() => { recordingSec.value++; }, 1000);
    setSavedMsg(t("正在录音（{name}）：请播放参考视频，完成后点「停止并克隆」", { name: card.name }));
  } catch (e) {
    // 1401：启动失败（MediaRecorder 构造/start 抛错）时已半赋值 stream/recordingChar，
    // 不清理则守卫永久拦截且取消按钮归属错乱。失败即复位，下次可直接重试。
    stopRecordingNow();
    recordingChar.value = null;
    setSavedMsg(t("录音启动失败：{error}", { error: errMsg(e) }), "err");
  }
}

/** 停止录音并作为参考音频克隆（10s~5min，符合 MiniMax 要求） */
async function stopRecordingAndClone(card: CharacterCard): Promise<void> {
  const config = activeConfig("tts");
  if (!config) { setSavedMsg(t("请先配置 TTS"), "err"); return; }
  const recorder = recorderRef.value;
  if (!recorder) return;
  // 1401：录音只属于 recordingChar 的角色，串卡停止会把 A 的分片混入 B 的克隆音频。
  if (recordingChar.value !== null && recordingChar.value !== card.id) {
    setSavedMsg(t("当前正在录音的不是该角色，请先停止当前录音"), "err");
    return;
  }
  const cardId = recordingChar.value;
  recordingChar.value = null;
  const secs = recordingSec.value;
  if (recordTimer !== undefined) { window.clearInterval(recordTimer); recordTimer = undefined; }
  // 先等 stop 事件把收尾 dataavailable 派发完，再读取录到的分片
  await stopRecordingAndWait(recorder);
  stopRecordingNow();
  const chunks = recordChunksRef.value;
  if (secs < 10) { setSavedMsg(t("录音时长不足（{sec}s），MiniMax 要求至少 10 秒", { sec: secs }), "err"); return; }
  if (secs > 300) { setSavedMsg(t("录音过长（{sec}s），请控制在 5 分钟内", { sec: secs }), "err"); return; }
  if (!chunks.length) { setSavedMsg(t("未录制到音频"), "err"); return; }
  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  const audioB64 = await blobToBase64(blob);
  const isWav = recorder.mimeType.includes("wav");
  const mime = isWav ? "audio/wav" : recorder.mimeType || "audio/webm";
  const fileName = `record_${Date.now()}.${isWav ? "wav" : "webm"}`;
  voiceBusy.value = cardId ?? card.id;
  try {
    const profile = await createMiniMaxVoiceProfile({ name: `${card.name} 录音`, configId: config.id, fileName, mime, audioB64, consent: true });
    card.voiceProfileId = profile.id; card.voiceName = undefined; setSavedMsg(t("已用录音创建并绑定克隆声音：{name}", { name: profile.name }));
  } catch (error) { setSavedMsg(t("创建声音失败：{error}", { error: errMsg(error) }), "err"); }
  finally { voiceBusy.value = null; }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? "").split(",")[1] ?? "");
    reader.onerror = () => reject(new Error(t("文件读取失败")));
    reader.readAsDataURL(blob);
  });
}

async function pickReferenceImage(card: CharacterCard): Promise<void> {
  if (!isTauri()) {
    refImgTarget.value = card;
    refImgInput.value?.click();
    return;
  }
  const picked = await open({
    multiple: false,
    filters: [{ name: t("参考图"), extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  if (!picked || typeof picked !== "string") return;
  // #1520：同 chooseVoiceReference——不登记目录，跨盘的参考图读不到
  await blessParentDir(picked);
  try {
    const b64 = await tauri.readFileBase64(picked);
    card.referenceImage = b64;
    setSavedMsg(t("已为「{name}」设置参考图：{file}（记得点「保存卡片」）", { name: card.name, file: picked.split(/[\\/]/).pop() ?? "" }));
  } catch (e) {
    setSavedMsg(t("读取参考图失败：{error}", { error: errMsg(e) }), "err");
  }
}

async function onRefImgFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const card = refImgTarget.value;
  if (!file || !card) return;
  try {
    const b64 = await fileToBase64(file, t("文件读取失败"));
    const vPath = `/app/materials/ref_${Date.now()}_${file.name}`;
    await vfsWriteFileBase64(vPath, b64);
    card.referenceImage = b64;
    setSavedMsg(t("已为「{name}」设置参考图（记得点「保存卡片」）", { name: card.name }));
  } catch (err) {
    setSavedMsg(t("读取参考图失败：{error}", { error: (err as Error).message }), "err");
  } finally {
    refImgTarget.value = null;
  }
}


const castBusy = ref(false);

/** 一键 AI 选音色：按角色性格/音色描述从音色库重新分配（已绑定克隆音色的角色跳过） */
async function aiCastVoices(): Promise<void> {
  const cfg = activeConfig("llm");
  if (!cfg?.apiKey) {
    setSavedMsg(t("请先在「API 配置」里配置文本 LLM（音色库取 TTS 配置）"), "err");
    return;
  }
  const targets = local.value.characters.filter((c) => !c.voiceProfileId);
  if (!targets.length) {
    setSavedMsg(t("没有可分配的角色（已绑定克隆音色的角色会跳过）"), "err");
    return;
  }
  if (targets.some((c) => c.voiceName) && !(await confirmDialog({ title: t("将为 {n} 个角色重新分配音色（已绑定克隆音色的角色跳过）。继续吗？", { n: targets.length }), tone: "danger" }))) return;
  castBusy.value = true;
  setSavedMsg(t("AI 正在挑选音色…"));
  try {
    const assignments = await aiAssignVoices(cfg, targets, voiceLibraryFor(activeConfig("tts")));
    const byId = new Map(local.value.characters.map((c) => [c.id, c]));
    let n = 0;
    for (const a of assignments) {
      const ch = byId.get(a.characterId);
      if (ch && !ch.voiceProfileId) {
        ch.voiceName = a.voiceName;
        n++;
      }
    }
    setSavedMsg(t("AI 已为 {n} 个角色分配音色（记得点「保存卡片」）", { n }));
  } catch (e) {
    setSavedMsg(t("AI 选音色失败：{error}", { error: errMsg(e) }), "err");
  } finally {
    castBusy.value = false;
  }
}

async function save(): Promise<void> {
  // 运行中禁止保存：保存会写 cards.json 并可能删除图像缓存文件，与管线并发会互相覆盖
  if (pipelineBusy.value || assetBusy.value || queueRunning.value) {
    setSavedMsg(t("已有生成任务在运行：请等它完成（或先点「停止」）后再保存卡片，避免与管线互相覆盖"), "err");
    return;
  }
  // 1410：AI 识别/音色克隆/AI 选音色/录音在途时禁止保存——它们完成后只写内存不落盘，
  // 此时保存会把不含新字段的快照写盘，内存与磁盘分叉、重启后付费结果丢失。
  if (shouldBlockCardSave({
    saving: busy.value,
    recognizing: charRecognizing.value !== null,
    voiceBusy: voiceBusy.value !== null,
    castBusy: castBusy.value,
    recording: recordingChar.value !== null,
  })) {
    setSavedMsg(t("有识别/克隆/选音色/录音任务在进行：请等它完成后再保存卡片，否则新结果只在内存、重启会丢失"), "err");
    return;
  }
  // 「同时重写剧本」= 清空全部章节剧本缓存（下次生成重写，消耗 token）：执行前确认
  if (invalidateScript.value && !(await confirmDialog({ title: t("已勾选「同时重写剧本」：保存会清空全部章节的剧本缓存（下次生成需重写剧本，消耗 token）。继续吗？"), tone: "danger" }))) return;
  busy.value = true;
  setSavedMsg("");
  try {
    await saveEditedCards(projectState.outputDir, local.value, (m, level = "info") => {
      // 保存回调的 warn 也是失败信号（错误路径抛异常，走下面的 catch）
      setSavedMsg(m, level === "warn" ? "err" : "ok");
    }, invalidateScript.value, !activeConfig("llm")?.apiKey);
    // F1：先同步基线再 emit。父组件会把 props.cards 换成等价的新对象（引用变化必然触发
    // deep watcher）；不先对齐基线，watcher 就会把这次自我回写当成"外部数据变了"，
    // 用红色 err 提示覆盖掉刚显示的「已保存」。
    markSynced();
    emit("saved", local.value);
  } catch (e) {
    setSavedMsg(t("保存失败：{error}", { error: errMsg(e) }), "err");
  } finally {
    busy.value = false;
  }
}

async function reset(): Promise<void> {
  if (!(await confirmDialog({ title: t("放弃所有未保存的修改，恢复为上次生成时的卡片？"), tone: "danger" }))) return;
  local.value = shallowCopyCards(props.cards);
  // 放弃修改后本地内容与外部数据一致，基线也要对齐，否则下一次父组件回写会被误判为冲突
  markSynced();
  setSavedMsg(t("已恢复为上次生成时的卡片"));
}

function addCostume(c: CharacterCard): void {
  if (!c.costumes) c.costumes = [];
  // id 去重：删后重加不再撞号（撞号会导致两套服装生成同一张图互相覆盖）
  const used = new Set(c.costumes.map((x) => x.id));
  let n = c.costumes.length + 1;
  while (used.has(`costume_${n}`)) n++;
  const base = `costume_${n}`;
  c.costumes.push({
    id: base,
    name: t("新服装"),
    prompt: `${c.imagePrompt}, wearing [${t("描述该服装的款式/颜色/材质")}]`,
  });
}

async function confirmClearRefImage(card: CharacterCard): Promise<void> {
  if (!(await confirmDialog({ title: t("清除「{name}」的参考图？（保存后生效）", { name: card.name }), tone: "danger" }))) return;
  card.referenceImage = undefined;
  card.referenceImagePath = undefined;
}

async function removeCostume(c: CharacterCard, idx: number): Promise<void> {
  const target = c.costumes?.[idx];
  if (!(await confirmDialog({ title: t("删除服装「{name}」？未保存前可点「放弃修改」找回。", { name: target?.name ?? target?.id ?? "" }), tone: "danger" }))) return;
  c.costumes?.splice(idx, 1);
  if (!c.costumes?.length) c.costumes = undefined;
}

onBeforeUnmount(() => {
  stopRecordingNow();
});
</script>

<template>
  <div class="card">
    <input ref="voiceFileInput" type="file" accept="audio/*" style="display: none" @change="onVoiceFile" />
    <div class="flex items-center justify-between mb-3">
      <h3 class="mb-0">{{ t("角色卡编辑（{n}）", { n: local.characters.length }) }}</h3>
      <div class="flex gap-2 flex-none">
        <label class="opt-item" style="margin: 0" :title="t('勾选后保存会清空剧本缓存，下次生成全部章节重新写剧本（白烧较多 token）；仅改了台词相关内容时才需要')">
          <input type="checkbox" v-model="invalidateScript" />
          {{ t("同时重写剧本") }}
        </label>
        <button
          v-if="cameoSuggestions.length"
          class="btn secondary small"
          :disabled="busy"
          :title="t('按已生成的剧本统计：这些角色只出场 1 章，设为路人档可省下大量表情/服装/动作差分（可随时改回）')"
          @click="applyCameoTier"
        >{{ t("把出场 ≤1 章的角色设为「路人」档（{n}）", { n: cameoSuggestions.length }) }}</button>
        <button class="btn secondary small" :disabled="busy || castBusy" @click="aiCastVoices">
          {{ castBusy ? t("AI 挑选中…") : t("AI 选音色") }}
        </button>
        <button class="btn small" :disabled="busy || charRecognizing !== null || voiceBusy !== null || castBusy || recordingChar !== null" @click="save">{{ t("保存卡片") }}</button>
        <button class="btn secondary small" @click="reset">{{ t("放弃修改") }}</button>
      </div>
    </div>
    <p v-if="savedMsg" class="small mb-2" :style="{ color: savedMsgLevel === 'err' ? 'var(--err)' : 'var(--ok)' }">{{ savedMsg }}</p>
      <p class="hint mb-2">
        {{ t("保存后：只有绘画相关改动（立绘/三视图/动作/服装/表情提示词）会作废对应图片缓存；改音色/文字不重画图。剧本缓存默认保留。背景/CG 保留。") }}
      </p>

    <Disclosure
      v-for="c in local.characters"
      :key="c.id"
      :title="c.name"
      :badge="c.isNpc ? t('NPC') : undefined"
      :subtitle="c.id"
      :open="openChar === c.id"
      @update:open="(v) => (openChar = v ? c.id : null)"
    >
      <div class="row">
        <label class="field"><span>{{ t("姓名") }}</span><input type="text" v-model="c.name" /></label>
        <label class="field"><span>{{ t("性别") }}</span>
          <select v-model="c.gender">
            <option :value="undefined">{{ t("自动识别") }}</option>
            <option value="male">{{ t("男") }}</option>
            <option value="female">{{ t("女") }}</option>
          </select>
        </label>
        <label class="field"><span>{{ t("主题色") }}</span><input type="text" v-model="c.color" placeholder="#3b5bdb" /></label>
      </div>
      <div class="row">
        <label class="field grow-2">
          <span>{{ t("图片档位") }}</span>
          <select v-model="c.figureTier">
            <option :value="undefined">{{ t("自动（按角色重要度）") }}</option>
            <option value="main">{{ t("主要角色（全量）") }}</option>
            <option value="supporting">{{ t("次要角色（精简）") }}</option>
            <option value="cameo">{{ t("路人（最省）") }}</option>
          </select>
          <span class="hint">{{ t("图片档位决定该角色生成多少张立绘/表情/服装/动作：主要＝全量；次要＝表情 5 张、服装 1 套、动作 1 个；路人＝默认立绘＋1 张表情（无服装/动作）。渲染端对缺失差分有回退，不会出现空场。") }}</span>
          <span v-if="screenChapters.get(c.id) !== undefined" class="hint">{{ t("出场章节：{n}", { n: screenChapters.get(c.id) ?? 0 }) }}</span>
        </label>
      </div>
      <label class="field"><span>{{ t("外貌") }}</span><input type="text" v-model="c.appearance" /></label>
      <label class="field"><span>{{ t("服装") }}</span><input type="text" v-model="c.clothing" /></label>
      <label class="field"><span>{{ t("性格") }}</span><input type="text" v-model="c.personality" /></label>
      <div class="row">
        <label class="field grow-2">
          <span>{{ t("音色描述") }}</span>
          <input type="text" v-model="c.voiceDesc" />
        </label>
        <label class="field">
          <span>{{ t("TTS 音色") }}</span>
          <select v-model="c.voiceName" @change="c.voiceProfileId = undefined">
            <option v-if="!c.voiceName" :value="undefined" disabled>{{ t("选择音色…") }}</option>
            <!-- 性别过滤会把不匹配的原音色从列表里剔除：保留一个「当前音色」选项，
                 否则先选音色再改性别后下拉会显示空白，看起来像音色丢了 -->
            <option
              v-if="c.voiceName && !voiceOptionsForGender(c).some((v) => v.id === c.voiceName)"
              :value="c.voiceName"
            >{{ t("当前音色：") }}{{ c.voiceName }}</option>
            <option v-for="v in voiceOptionsForGender(c)" :key="v.id" :value="v.id">{{ v.label }}</option>
          </select>
        </label>
      </div>
      <div class="field">
        <span>{{ t("克隆声音（可跨项目复用）") }}</span>
        <select v-model="c.voiceProfileId" @change="c.voiceName = undefined">
          <option :value="undefined">{{ t("使用上方预设音色") }}</option>
          <option v-for="profile in voiceProfiles" :key="profile.id" :value="profile.id">{{ profile.name }}（{{ profile.voiceId }}）</option>
        </select>
        <div class="row mt-2">
          <button class="btn secondary small" :disabled="voiceBusy === c.id" @click="chooseVoiceReference(c)">{{ voiceBusy === c.id ? t("创建中...") : t("上传参考音频创建") }}</button>
          <button class="btn ghost small" :disabled="voiceBusy === c.id" @click="importCharacterVoice(c)">{{ t("导入已有 voice_id") }}</button>
        </div>
        <div class="row mt-2">
          <button
            v-if="recordingChar !== c.id"
            class="btn danger small"
            :disabled="voiceBusy === c.id || recordingChar !== null"
            @click="startSystemAudioRecording(c)"
          >🎙 {{ t("录音（捕获正在播放的声音）") }}</button>
          <template v-else>
            <button class="btn danger small" @click="stopRecordingAndClone(c)" :disabled="voiceBusy === c.id">
              {{ voiceBusy === c.id ? t("创建中...") : t("停止并克隆（{sec}s）", { sec: recordingSec }) }}
            </button>
            <button class="btn ghost small" @click="stopRecordingNow(); recordingChar = null; savedMsg = t('已取消录音'); savedMsgLevel = 'ok'">{{ t("取消") }}</button>
          </template>
        </div>
        <span v-if="recordingChar === c.id" class="hint small">{{ t("正在录音：请播放参考视频，系统会捕获其声音；至少 10 秒、最长 5 分钟。") }}</span>
        <span class="faint small">{{ t("创建时使用当前 TTS 配置；失败不会自动换成其他人物声音。AI 提取时默认从上方音色列表挑选。") }}</span>
      </div>
      <label class="field">
        <span>{{ t("立绘提示词（imagePrompt）") }}</span>
        <textarea v-model="c.imagePrompt" rows="3" />
      </label>
      <div class="field mt-2">
        <span class="flex items-center justify-between">
          <span>{{ t("服装差分（数量不限，按剧情添加）") }}</span>
          <button class="btn ghost small" @click="addCostume(c)">＋ {{ t("添加服装") }}</button>
        </span>
        <div v-for="(ct, ci) in c.costumes || []" :key="ct.id" class="costume-item">
          <div class="row items-center gap-2">
            <input type="text" v-model="ct.name" class="grow small" :placeholder="t('服装名（如 日常服/礼服/战斗服）')" />
            <input type="text" v-model="ct.id" class="small" style="flex: 0.8; font-family: var(--mono)" placeholder="casual" />
            <button class="btn danger small" @click="removeCostume(c, ci)">{{ t("删除") }}</button>
          </div>
          <textarea v-model="ct.prompt" rows="2" class="mt-2 small" :placeholder="t('该服装的英文图像提示词（人物外貌一致 + 服装描述）')" />
        </div>
        <p v-if="!c.costumes?.length" class="faint small mt-2">{{ t("未添加服装差分（可仅用默认服装）") }}</p>
      </div>
      <label class="field">
        <span>{{ t("三视图提示词（threeViewPrompt，可选）") }}</span>
        <textarea v-model="c.threeViewPrompt" rows="3" :placeholder="t('留空则由立绘提示词自动推导')" />
      </label>
      <div class="row">
        <span class="hint">{{ t("参考图（图生图保持一致）：") }}</span>
        <span v-if="c.referenceImage || c.referenceImagePath" class="tag ok">{{ t("已设置") }}</span>
        <span v-else class="tag">{{ t("未设置") }}</span>
        <button class="btn secondary small" @click="pickReferenceImage(c)" :title="t('选择后仅暂存，记得点右上「保存卡片」才落盘')">{{ t("上传参考图…") }}</button>
        <button v-if="c.referenceImage || c.referenceImagePath" class="btn danger small" @click="confirmClearRefImage(c)">{{ t("清除") }}</button>
        <input v-if="!isTauri()" :ref="bindRefImgInput" type="file" accept="image/*" style="display: none" @change="onRefImgFile" />
      </div>
      <div class="row mt-2">
        <button class="btn small" :disabled="charRecognizing === c.id || (!c.referenceImage && !c.referenceImagePath)" @click="recognizeChar(c)">
          <span v-if="charRecognizing === c.id" class="spinner" />
          {{ charRecognizing === c.id ? t("AI 识别中…") : t("用参考图 AI 识别角色（生成描述/提示词）") }}
        </button>
        <span v-if="c.referenceImage || c.referenceImagePath" class="faint small">{{ t("AI 会按参考图生成外貌/服装/性格/立绘与三视图提示词，填入上方字段") }}</span>
      </div>
    </Disclosure>
  </div>

  <div class="card">
    <h3 class="mb-3">{{ t("物品卡编辑（{n}）", { n: local.items.length }) }}</h3>
    <Disclosure
      v-for="it in local.items"
      :key="it.id"
      :title="it.name"
      :subtitle="it.id"
      :open="openItem === it.id"
      @update:open="(v) => (openItem = v ? it.id : null)"
    >
      <label class="field"><span>{{ t("名称") }}</span><input type="text" v-model="it.name" /></label>
      <label class="field"><span>{{ t("外观") }}</span><input type="text" v-model="it.appearance" /></label>
      <label class="field"><span>{{ t("剧情意义") }}</span><input type="text" v-model="it.note" /></label>
      <label class="field">
        <span>{{ t("物品图提示词") }}</span>
        <textarea v-model="it.imagePrompt" rows="2" />
      </label>
    </Disclosure>
  </div>

  <div class="card">
    <h3 class="mb-3">{{ t("场景卡编辑（{n}）", { n: local.scenes.length }) }}</h3>
    <Disclosure
      v-for="s in local.scenes"
      :key="s.id"
      :title="s.location"
      :subtitle="s.id"
      :open="openScene === s.id"
      @update:open="(v) => (openScene = v ? s.id : null)"
    >
      <div class="row">
        <label class="field"><span>{{ t("地点") }}</span><input type="text" v-model="s.location" /></label>
        <label class="field"><span>{{ t("氛围") }}</span><input type="text" v-model="s.atmosphere" /></label>
        <label class="field"><span>{{ t("时间") }}</span><input type="text" v-model="s.time" /></label>
      </div>
      <label class="field">
        <span>{{ t("背景图提示词") }}</span>
        <textarea v-model="s.imagePrompt" rows="2" />
      </label>
    </Disclosure>
  </div>

  <!-- #799 世界观卡（只读展示段：地图/任务/组织/器物/制度类设定；仅展示提取结果，不可编辑） -->
  <div class="card">
    <h3 class="mb-3">{{ t("世界观卡（{n}）", { n: (local.lore ?? []).length }) }}</h3>
    <p class="hint mb-2">{{ t("世界观卡只读：展示提取到的地图/路线、任务/委托、组织/制度、器物/货币类设定（content 为原文关键信息，未做概括）。") }}</p>
    <p v-if="!(local.lore ?? []).length" class="faint small">{{ t("暂无世界观卡（提取时会自动收录设定类描写）。") }}</p>
    <Disclosure
      v-for="l in (local.lore ?? [])"
      :key="l.id"
      :title="l.title"
      :subtitle="`${l.id} · ${l.kind}`"
      :open="openLore === l.id"
      @update:open="(v) => (openLore = v ? l.id : null)"
    >
      <div class="row">
        <label class="field"><span>{{ t("类别") }}</span><input type="text" :value="l.kind" disabled readonly /></label>
        <label v-if="l.sourceNote" class="field"><span>{{ t("出处") }}</span><input type="text" :value="l.sourceNote" disabled readonly /></label>
      </div>
      <label class="field">
        <span>{{ t("设定内容（原文关键信息）") }}</span>
        <textarea :value="l.content" rows="3" disabled readonly />
      </label>
    </Disclosure>
  </div>
</template>
