<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { t } from "../i18n";
import { open } from "@tauri-apps/plugin-dialog";
import { projectState, pushLog, scheduleSave } from "../stores/project";
import { activeConfig } from "../stores/config";
import { concurrencyFor } from "../stores/configMigration";
import { tauri, isTauri, blessParentDir } from "../utils/tauri";
import { errMsg } from "../utils/errors";
import { fileToBase64 } from "../utils/file";
import { configIsUsable } from "../api/providers";
import { useAssetThumbs } from "../composables/useAssetThumbs";
import { confirmDialog } from "../composables/useConfirmDialog";
import LazyThumb from "./LazyThumb.vue";
import AssetPreview from "./AssetPreview.vue";
import { finishRunActivity, isRunActivityActive, startRunActivity, updateRunActivity } from "../stores/runLog";
import type { CharacterCard, ProjectVisualBible, StyleSource } from "../core/types";
import {
  acceptCharacterSheet,
  approveVisualBible,
  computeProjectVisualBibleFingerprint,
  createVisualBibleDraft,
  loadVisualBible,
  localizeVisualBibleApprovalError,
  localizeVisualBibleApprovalErrors,
  persistRegeneratedCharacterDescription,
  refreshVisualBibleFingerprint,
  regenerateAllCharacterSheets,
  regenerateCharacterDescription,
  regenerateCharacterSheet,
  regenerateCostumeSheet as regenerateCostumeSheetApi,
  regenerateStyleSample,
  replaceCharacterReference,
  replaceStyleReference,
  rewriteStyleDescription,
  listStaleVisualBibleArtifacts,
  purgeStaleVisualBibleArtifacts,
  syncBibleCharactersWithCards,
  updateStyleDescription,
  validateVisualBibleForApproval,
  visualBiblePath,
} from "../core/visualBible";
import type { VisualBibleImageInput } from "../core/visualBible";
import { visualBibleErrorMessage } from "../core/visualBibleWorkflow";
import { figureCostumeEntries } from "../core/images";
import { useGenerateController } from "../stores/generate";

interface PendingImage {
  dataB64: string;
  mime: string;
  dataUrl: string;
}

const emit = defineEmits<{
  (e: "approve"): void;
  (e: "changed"): void;
  (e: "prepare"): void;
}>();

const { mimeOf } = useAssetThumbs();
// 运行态锁：生成中禁止批准（批准会启动图像/配音续跑，双管线同时写同一目录会互相覆盖）
const { busy: pipelineBusy, assetBusy, queueRunning } = useGenerateController();

const styleSource = ref<StyleSource>("novel_analysis");
const styleFileInput = ref<HTMLInputElement | null>(null);
const charFileInput = ref<HTMLInputElement | null>(null);
const charUploadTarget = ref("");
const pendingStyleImage = ref<PendingImage | null>(null);
const pendingCharImages = ref<Record<string, PendingImage>>({});
const styleDescriptionText = ref("");
const rewriteInstruction = ref("");
/** 草稿创建在全局运行态里的 key：切页后据此恢复「生成中」按钮态，避免重复启动一次全量付费出图 */
const VB_DRAFT_KEY = "vb-draft";
/** 同步卡片 / 全局重新生成 的全局运行态 key（同样要跨切页存活） */
const VB_SYNC_KEY = "vb-sync";
const VB_REGEN_KEY = "vb-regen-all";
const creating = ref(false);
const createProgress = ref<{ phase: "style" | "threeview"; done: number; total: number } | null>(null);
const busyKey = ref("");
/**
 * 角色级任务用「集合」而不是「单槽」。
 *
 * 旧实现所有角色共用 busyKey 一个槽 + runLocked 一刀切（!!busyKey.value），于是点某个角色的
 * 「重新生成三视图」，其余所有角色的按钮全部变灰——「重新生成一个，其他就没法生成」。
 * 现在角色级 key 进 charBusy 集合：多个角色可同时重生成，互不阻塞、互不覆盖 spinner；
 * busyKey 只留给全局操作（风格改写/示例图/同步卡片/全局重生成/批准…）。
 */
const charBusy = ref<Set<string>>(new Set());
function markCharBusy(key: string): void {
  const next = new Set(charBusy.value);
  next.add(key);
  charBusy.value = next;
}
function clearCharBusy(key: string): void {
  const next = new Set(charBusy.value);
  next.delete(key);
  charBusy.value = next;
}
/** 该角色自己是否有任务在跑：用于「只锁自己这一行」的按钮 */
function isCharBusyFor(id: string): boolean {
  for (const key of charBusy.value) {
    // char-sheet:ID / char-desc:ID / char-accept:ID / char-ref:ID
    if (key.endsWith(`:${id}`)) return true;
    if (key.startsWith(`char-sheet-ct:${id}:`)) return true;
  }
  return false;
}
const createError = ref("");
const styleError = ref("");
const approvalError = ref("");
const charErrors = ref<Record<string, string>>({});
const approvalErrors = ref<string[]>([]);
const preview = ref<{ path: string; label: string } | null>(null);

const bible = computed<ProjectVisualBible | null>(() => projectState.visualBible);
const characters = computed<CharacterCard[]>(() => projectState.lastResult?.cards.characters ?? []);
const outputDir = computed(() => projectState.outputDir);

/**
 * 旧修订产物清理：每次重跑守门都会生成一批带新修订号的文件，旧修订留在盘上不再被引用
 * （实测某项目 169 张 / 228 MB 里只有 26 张是清单引用的）。这里只统计与删除**清单不再引用**的图，
 * 当前清单引用的产物一个都不动。
 */
const staleArtifacts = ref<{ files: number; bytes: number } | null>(null);
const purgeBusy = ref(false);
async function refreshStaleArtifacts(): Promise<void> {
  if (!outputDir.value) {
    staleArtifacts.value = null;
    return;
  }
  try {
    const stale = await listStaleVisualBibleArtifacts(outputDir.value);
    staleArtifacts.value = { files: stale.files.length, bytes: stale.bytes };
  } catch {
    staleArtifacts.value = null;
  }
}
async function purgeStaleArtifacts(): Promise<void> {
  const dir = outputDir.value;
  const stale = staleArtifacts.value;
  if (!dir || !stale?.files) return;
  const mb = (stale.bytes / 1048576).toFixed(1);
  if (!(await confirmDialog({
    title: t("删除 {n} 张不再被守门清单引用的旧修订产物（约 {mb} MB）？当前清单引用的图不会动，删除后无法恢复。", { n: stale.files, mb }),
    tone: "danger",
  }))) return;
  purgeBusy.value = true;
  try {
    const result = await purgeStaleVisualBibleArtifacts(dir);
    pushLog({
      step: "视觉守门",
      message: `已清理旧修订产物 ${result.deleted} 张（${(result.bytes / 1048576).toFixed(1)} MB）${result.failed ? `，${result.failed} 张删除失败（可稍后重试）` : ""}`,
      level: result.failed ? "warn" : "success",
      at: Date.now(),
    });
    await refreshStaleArtifacts();
  } catch (e) {
    pushLog({ step: "视觉守门", message: `清理旧修订产物失败：${errMsg(e).slice(0, 120)}`, level: "error", at: Date.now() });
  } finally {
    purgeBusy.value = false;
  }
}

const bibleNeedsReview = computed(() => !bible.value || bible.value.status !== "approved");
const hasCards = computed(() => characters.value.length > 0);
const stylePreviewSrc = computed(() => pendingStyleImage.value?.dataUrl || (bible.value ? vbPath(bible.value.styleReferencePath) : ""));
// 改写类操作统一锁：主管线/素材批量/章节队列/草稿生成中，任何改写与重生成都必须禁用——
// 双管线并发会同时写 visual-bible.json / cards 并重复计费（此前仅「批准」有三锁）
const runLocked = computed(() => !!busyKey.value || charBusy.value.size > 0 || creating.value || !!pipelineBusy.value || !!assetBusy.value || !!queueRunning.value);
/** 角色行按钮的锁：只受全局任务影响，**不受其他角色影响**（这就是「独立重生成」的关键） */
const charRowLocked = computed(() => !!busyKey.value || creating.value || !!pipelineBusy.value || !!assetBusy.value || !!queueRunning.value);

/** 视觉守门批量操作的取消信号：当前请求完成后不再调度后续（已完成的部分按操作语义保留），供「中断」按钮使用 */
const vbAbort = ref(false);
function requestVbAbort(): void {
  vbAbort.value = true;
  pushLog({ step: "视觉守门", message: "已请求中断：当前请求完成后停止调度后续（已完成的结果保留）", level: "warn", at: Date.now() });
}
/** 「中断」只对会检查 vbAbort 的批量操作（创建草稿/同步卡片/全局重生成）有意义；
 * 单次请求类操作（单角色/单服装/保存风格等）显示中断按钮但点了无效，反而误导。 */
const canAbortVb = computed(() =>
  creating.value || busyKey.value === "regenerate-all" || busyKey.value === "sync-cards",
);
const canCreateDraft = computed(() => {
  if (creating.value || !hasCards.value || !outputDir.value) return false;
  if (pipelineBusy.value || assetBusy.value || queueRunning.value) return false;
  if (styleSource.value === "reference_image") return !!pendingStyleImage.value;
  return true;
});
const canApprove = computed(() => {
  return !!bible.value
    && bibleNeedsReview.value
    && approvalErrors.value.length === 0
    && !creating.value
    && !busyKey.value
    && charBusy.value.size === 0
    && !pipelineBusy.value
    && !assetBusy.value
    && !queueRunning.value;
});

const bibleStatusLabel = computed(() => {
  if (!bible.value) return t("未创建");
  if (bible.value.status === "approved") return t("已批准");
  if (bible.value.status === "stale") return t("已失效，需重新确认");
  return t("草稿");
});

const resumeHint = computed(() => {
  if (!bible.value || bible.value.status === "approved") return "";
  return t("批准后将续跑已勾选的图像及后续阶段");
});

/**
 * #1484：缩略图「点击放大」的键盘可达性。div + @click 对键盘/读屏用户等于不存在
 * （项目在 styles.css 里把头部 div 换成原生 button 就是为了这个，缩略图当时漏了）。
 * 缩略图内部嵌有按钮/复选框，不能整体换成 <button>（非法嵌套），故补 role/tabindex/键处理，
 * 且只在确有图可预览时暴露为可操作。
 */
function thumbA11y(path: string | undefined, label: string): Record<string, unknown> {
  if (!path) return {};
  return {
    role: "button",
    tabindex: "0",
    "aria-label": label,
    onKeydown: (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      openPreview(path, label);
    },
  };
}

function openPreview(path: string, label: string): void {
  if (path) preview.value = { path, label };
}

function vbPath(storedPath: string | undefined): string {
  if (!storedPath || !outputDir.value) return "";
  try {
    return visualBiblePath(outputDir.value, storedPath);
  } catch {
    return "";
  }
}


function imageInput(dataB64: string, mime: string): VisualBibleImageInput {
  return { dataB64, mime };
}

async function pickStyleFile(): Promise<void> {
  if (!isTauri()) {
    styleFileInput.value?.click();
    return;
  }
  const picked = await open({
    multiple: false,
    filters: [{ name: t("参考图"), extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  if (!picked || typeof picked !== "string") return;
  // #1520：登记所在目录，否则白名单外（D 盘等）的参考图读不到
  await blessParentDir(picked);
  try {
    const dataB64 = await tauri.readFileBase64(picked);
    const mime = mimeOf(picked);
    pendingStyleImage.value = { dataB64, mime, dataUrl: `data:${mime};base64,${dataB64}` };
    styleError.value = "";
  } catch (e) {
    styleError.value = t("读取参考图失败：{error}", { error: errMsg(e) });
  }
}

async function onStyleFileChange(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const dataB64 = await fileToBase64(file);
  const mime = file.type || "image/png";
  pendingStyleImage.value = { dataB64, mime, dataUrl: `data:${mime};base64,${dataB64}` };
  styleError.value = "";
}

async function pickCharacterFile(characterId: string): Promise<void> {
  charUploadTarget.value = characterId;
  if (!isTauri()) {
    charFileInput.value?.click();
    return;
  }
  const picked = await open({
    multiple: false,
    filters: [{ name: t("角色参考图"), extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  if (!picked || typeof picked !== "string") return;
  // #1520：同上，先登记目录
  await blessParentDir(picked);
  try {
    const dataB64 = await tauri.readFileBase64(picked);
    const mime = mimeOf(picked);
    pendingCharImages.value[characterId] = { dataB64, mime, dataUrl: `data:${mime};base64,${dataB64}` };
    charErrors.value[characterId] = "";
  } catch (e) {
    charErrors.value[characterId] = t("读取参考图失败：{error}", { error: errMsg(e) });
  }
}

async function onCharFileChange(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const characterId = charUploadTarget.value;
  if (!file || !characterId) return;
  const dataB64 = await fileToBase64(file);
  const mime = file.type || "image/png";
  pendingCharImages.value[characterId] = { dataB64, mime, dataUrl: `data:${mime};base64,${dataB64}` };
  charErrors.value[characterId] = "";
}

async function refreshFingerprint(): Promise<void> {
  const current = bible.value;
  const novel = projectState.novel;
  const cards = projectState.lastResult?.cards;
  if (!current || !novel || !cards || !outputDir.value) return;
  const fingerprint = await computeProjectVisualBibleFingerprint(outputDir.value, current, novel, cards.characters);
  await refreshVisualBibleFingerprint(outputDir.value, current, fingerprint, cards.characters);
}

/**
 * 进入面板时把草稿/失效态的指纹对齐到当前输入。
 * 批准接口要求「存档指纹 == 当前指纹」，否则直接报 fingerprint is stale 而面板上并没有刷新入口：
 * 项目在别处（换小说/换卡片/换风格）动过之后，用户就会卡在「点批准 → 报错 → 永远批准不了」，
 * 图像阶段则一直判「输入已经变化」，图片始终生成不出来。
 * 已批准（approved）的草稿不动，避免把变化过的输入悄悄重新盖章。
 */
async function syncFingerprintBeforeApproval(): Promise<void> {
  if (!bible.value || bible.value.status === "approved") return;
  try {
    await refreshFingerprint();
  } catch {
    /* 指纹对齐失败不阻断面板使用：点批准时还会再报一次具体原因 */
  }
}

// 旧修订产物的统计随项目/守门状态变化刷新（进面板、换项目、重建草稿后）
watch(outputDir, () => void refreshStaleArtifacts(), { immediate: true });
watch(() => bible.value?.status, () => void refreshStaleArtifacts());

onMounted(() => {
  void syncFingerprintBeforeApproval();
  // 切页会销毁本组件（App.vue 用 <component :is> 且没有 KeepAlive），但后台任务仍在跑。
  // 回来后必须恢复「生成中」态：否则按钮重新可点，会再启动一次全量付费出图（重复计费）。
  if (isRunActivityActive(VB_DRAFT_KEY)) creating.value = true;
  if (isRunActivityActive(VB_SYNC_KEY)) busyKey.value = "sync-cards";
  if (isRunActivityActive(VB_REGEN_KEY)) busyKey.value = "regenerate-all";
});

async function refreshApprovalValidation(): Promise<void> {
  const current = bible.value;
  if (!current || !characters.value.length || !outputDir.value) {
    approvalErrors.value = [];
    return;
  }
  const result = await validateVisualBibleForApproval(
    outputDir.value,
    current,
    characters.value.map((character) => character.id),
  );
  approvalErrors.value = result.errors;
}

/** #1409：core 的批准校验错误是英文硬编码；渲染前经 localizeVisualBibleApprovalError 映射为 t() key。 */
/**
 * 但 25 个角色各来一条「…的三视图尚未确认，请先点「确认此角色」」，批准条就变成一堵
 * 25 行的墙：用户看不出总共有几类问题、也不知道该从哪儿下手。这里按 key 归类，
 * 把重复最多的「尚未确认」收成一条并列出角色名，其余类型（缺失/不可读/版本不一致）保持逐条。
 */
const ACCEPT_ERROR_KEY = "角色「{id}」的三视图尚未确认，请先点「确认此角色」";
const localizedApprovalErrors = computed(() => {
  const pendingIds: string[] = [];
  const others: string[] = [];
  for (const entry of localizeVisualBibleApprovalErrors(approvalErrors.value)) {
    const id = entry.params?.id;
    if (entry.key === ACCEPT_ERROR_KEY && typeof id === "string") pendingIds.push(id);
    else others.push(t(entry.key, entry.params));
  }
  const summary: string[] = [];
  if (pendingIds.length === 1) summary.push(t(ACCEPT_ERROR_KEY, { id: pendingIds[0] }));
  else if (pendingIds.length > 1) {
    summary.push(t("{n} 个角色的三视图尚未确认：{names}", { n: pendingIds.length, names: pendingIds.join("、") }));
  }
  return [...summary, ...others];
});

/** #1409：approve/accept 抛错的英文 stale 文案同样本地化；ReferenceImage/Vision 等已有中文文案原样保留。 */
function visualBibleErrorText(error: unknown, context: { imageModel?: string; visionModel?: string }): string {
  const raw = visualBibleErrorMessage(error, context);
  const localized = localizeVisualBibleApprovalError(raw);
  return t(localized.key, localized.params);
}

/** #1445：core 在清单已落盘后才会抛「清单已发布，但发布后处理失败」——属成功态+待清理，非批准失败。 */
function isPostPublishCleanupFailure(error: unknown): boolean {
  const message = errMsg(error);
  return message.includes("已发布，但发布后处理失败") || message.includes("状态已落盘");
}

/** #1406：面板显式「刷新指纹」入口——改完输入后无需切页重进即可对齐指纹并重算批准校验。 */
async function refreshFingerprintManually(): Promise<void> {
  const current = bible.value;
  if (!current || !outputDir.value) return;
  busyKey.value = "refresh-fp";
  approvalError.value = "";
  try {
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("视觉守门指纹已刷新"), level: "success", at: Date.now() });
  } catch (e) {
    approvalError.value = visualBibleErrorText(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
  } finally {
    busyKey.value = "";
  }
}

watch(
  () => [bible.value, characters.value.map((character) => character.id).join(",")],
  () => {
    styleDescriptionText.value = bible.value?.styleDescription ?? "";
    void refreshApprovalValidation();
  },
  { deep: true, immediate: true },
);

watch(
  () => bible.value?.styleDescription,
  (value) => {
    if (typeof value === "string") styleDescriptionText.value = value;
  },
);

async function afterMutation(): Promise<void> {
  scheduleSave();
  emit("changed");
}

async function createDraft(): Promise<void> {
  createError.value = "";
  const cards = projectState.lastResult?.cards;
  const novel = projectState.novel;
  if (!cards || !novel || !outputDir.value) {
    createError.value = t("请先运行文本阶段，生成角色卡片");
    return;
  }
  const imageCfg = activeConfig("image");
  if (!imageCfg?.apiKey) {
    createError.value = t("尚未配置图像生成 API，无法生成视觉守门参考图");
    return;
  }
  if (styleSource.value === "reference_image" && !pendingStyleImage.value) {
    createError.value = t("请先选择一张风格参考图");
    return;
  }
  if (styleSource.value === "novel_analysis" && !activeConfig("llm")?.apiKey) {
    createError.value = t("整本小说风格分析需要配置文本 LLM API");
    return;
  }
  if (styleSource.value === "reference_image" && !configIsUsable(activeConfig("vision"), "vision")) {
    createError.value = t("参考图模式需要配置可用的图像识别（vision）API");
    return;
  }

  const characterReferences: Record<string, VisualBibleImageInput> = {};
  for (const [characterId, pending] of Object.entries(pendingCharImages.value)) {
    characterReferences[characterId] = imageInput(pending.dataB64, pending.mime);
  }
  const base = {
    outputDir: outputDir.value,
    novel,
    cards,
    imageCfg,
    characterReferences,
    onProgress: (phase: "style" | "threeview", done: number, total: number) => {
      // 只驱动面板内的阶段进度（风格分析按章分片、三视图按角色计数），
      // 全局进度条交给 onImageProgress——两者口径不同，混用会让进度条来回跳。
      createProgress.value = { phase, done, total };
    },
    // 真实出图数（含换装三视图）：这才是「第 n 张 / 共 m 张」
    onImageProgress: (done: number, total: number, label: string) => {
      updateRunActivity(VB_DRAFT_KEY, { done, total, detail: label });
    },
    isAborted: () => vbAbort.value,
  };

  vbAbort.value = false;
  creating.value = true;
  createProgress.value = null;
  startRunActivity({ key: VB_DRAFT_KEY, label: t("创建视觉守门草稿"), page: "generate" });
  pushLog({
    step: "视觉守门",
    message: `创建草稿开始（风格来源：${styleSource.value === "reference_image" ? "参考图" : "小说分析"}；${cards.characters.length} 个角色${Object.keys(pendingCharImages.value).length ? `，其中 ${Object.keys(pendingCharImages.value).length} 个带上传参考图` : ""}）`,
    level: "info",
    at: Date.now(),
  });
  try {
    const created = styleSource.value === "reference_image"
      ? await createVisualBibleDraft({
        ...base,
        styleSource: "reference_image",
        visionCfg: activeConfig("vision")!,
        styleReference: imageInput(pendingStyleImage.value!.dataB64, pendingStyleImage.value!.mime),
      })
      : await createVisualBibleDraft({
        ...base,
        styleSource: "novel_analysis",
        llmCfg: activeConfig("llm")!,
      });
    projectState.visualBible = created;
    pendingStyleImage.value = null;
    pendingCharImages.value = {};
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: `视觉守门草稿已生成（风格分析覆盖全书 ${novel.chapters.length} 章，${cards.characters.length} 个角色全部建档），请逐项确认后批准`, level: "success", at: Date.now() });
  } catch (e) {
    if (vbAbort.value) {
      // #1443：core 已让「末角色窗口中止」在落盘前抛错（不静默发布），但仍按实际落盘结果区分——
      // 发布后处理失败等已在磁盘留下草稿的情形不能再报「未保存任何内容」，否则用户重来再付一次全款。
      let savedDraft = false;
      try {
        const loaded = await loadVisualBible(outputDir.value);
        if (loaded.visualBible && loaded.visualBible.status === "draft") {
          projectState.visualBible = loaded.visualBible;
          savedDraft = true;
        }
      } catch {
        /* 读取失败则按未保存处理 */
      }
      pushLog({
        step: "视觉守门",
        message: savedDraft
          ? t("已中断创建草稿：草稿已完整保存（可在面板继续确认），已完成的图片保留在缓存")
          : t("已中断创建草稿：未保存任何内容（已完成的图片保留在缓存，可重新发起）"),
        level: "warn",
        at: Date.now(),
      });
      createError.value = "";
      if (savedDraft) {
        await refreshApprovalValidation();
        await afterMutation();
      }
    } else {
      createError.value = visualBibleErrorMessage(e, {
        imageModel: activeConfig("image")?.model,
        visionModel: activeConfig("vision")?.model,
      });
    }
  } finally {
    creating.value = false;
    createProgress.value = null;
    finishRunActivity(VB_DRAFT_KEY);
  }
}

async function saveStyleDescription(): Promise<void> {
  const current = bible.value;
  const description = styleDescriptionText.value.trim();
  if (!current || !outputDir.value) return;
  if (!description) {
    styleError.value = t("风格描述不能为空");
    return;
  }
  busyKey.value = "style-save";
  styleError.value = "";
  try {
    await updateStyleDescription(outputDir.value, current, description);
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("风格描述已更新，角色需重新确认"), level: "info", at: Date.now() });
  } catch (e) {
    styleError.value = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
  } finally {
    busyKey.value = "";
  }
}

async function rewriteStyle(): Promise<void> {
  const current = bible.value;
  const llmCfg = activeConfig("llm");
  if (!current || !outputDir.value) return;
  if (!llmCfg?.apiKey) {
    styleError.value = t("AI 重写风格需要配置文本 LLM API");
    return;
  }
  busyKey.value = "style-rewrite";
  styleError.value = "";
  if (!(await confirmDialog({ title: t("AI 重写将覆盖当前风格描述（含你的手改）。继续吗？"), tone: "danger" }))) {
    busyKey.value = "";
    return;
  }
  try {
    await rewriteStyleDescription(outputDir.value, current, {
      llmCfg,
      instruction: rewriteInstruction.value.trim() || undefined,
    });
    styleDescriptionText.value = current.styleDescription;
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("风格描述已由 AI 重写"), level: "success", at: Date.now() });
  } catch (e) {
    styleError.value = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
  } finally {
    busyKey.value = "";
  }
}

async function regenerateSample(): Promise<void> {
  const current = bible.value;
  const imageCfg = activeConfig("image");
  if (!current || !outputDir.value) return;
  if (current.styleSource !== "novel_analysis") {
    styleError.value = t("上传参考图模式不能重新生成示例图，请替换参考图");
    return;
  }
  if (!imageCfg?.apiKey) {
    styleError.value = t("重新生成风格示例需要配置图像生成 API");
    return;
  }
  busyKey.value = "style-sample";
  styleError.value = "";
  if (!(await confirmDialog({ title: t("重新生成风格示例图将覆盖旧图（角色需重新确认），并产生 1 张图片费用。继续吗？"), tone: "danger" }))) {
    busyKey.value = "";
    return;
  }
  try {
    await regenerateStyleSample(outputDir.value, current, imageCfg);
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("风格示例图已重新生成，需重新确认角色"), level: "success", at: Date.now() });
  } catch (e) {
    styleError.value = visualBibleErrorMessage(e, {
      imageModel: imageCfg.model,
      visionModel: activeConfig("vision")?.model,
    });
  } finally {
    busyKey.value = "";
  }
}

async function replaceStyleFromUpload(): Promise<void> {
  const current = bible.value;
  const visionCfg = activeConfig("vision");
  if (!current || !outputDir.value || !pendingStyleImage.value) return;
  if (!configIsUsable(visionCfg, "vision")) {
    styleError.value = t("替换参考图需要配置可用的图像识别（vision）API");
    return;
  }
  busyKey.value = "style-replace";
  styleError.value = "";
  try {
    await replaceStyleReference(outputDir.value, current, {
      visionCfg,
      image: imageInput(pendingStyleImage.value.dataB64, pendingStyleImage.value.mime),
    });
    pendingStyleImage.value = null;
    styleDescriptionText.value = current.styleDescription;
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("全局风格参考图已替换，需重新确认"), level: "success", at: Date.now() });
  } catch (e) {
    styleError.value = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: visionCfg.model,
    });
  } finally {
    busyKey.value = "";
  }
}

async function replaceCharacterFromUpload(characterId: string): Promise<void> {
  const current = bible.value;
  const pending = pendingCharImages.value[characterId];
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!current || !outputDir.value || !character || !pending) return;
  markCharBusy(`char-ref:${characterId}`);
  charErrors.value[characterId] = "";
  try {
    await replaceCharacterReference(
      outputDir.value,
      current,
      character,
      imageInput(pending.dataB64, pending.mime),
    );
    delete pendingCharImages.value[characterId];
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: `角色「${character.name}」参考图已替换，需重新生成三视图`, level: "info", at: Date.now() });
  } catch (e) {
    charErrors.value[characterId] = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
    clearCharBusy(`char-ref:${characterId}`);
    busyKey.value = "";
  }
}

async function regenerateCharacter(characterId: string): Promise<void> {
  const current = bible.value;
  const imageCfg = activeConfig("image");
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!current || !outputDir.value || !character) {
    pushLog({ step: "视觉守门", message: "三视图重新生成未执行：视觉守门数据或输出目录不可用，请先创建草稿", level: "warn", at: Date.now() });
    return;
  }
  if (!imageCfg?.apiKey) {
    charErrors.value[characterId] = t("重新生成三视图需要配置图像生成 API");
    return;
  }
  markCharBusy(`char-sheet:${characterId}`);
  charErrors.value[characterId] = "";
  if (!(await confirmDialog({ title: t("重新生成「{name}」的三视图？将覆盖当前版本（已确认的打回待确认），并产生 1 张图片费用。", { name: character.name }), tone: "danger" }))) {
    clearCharBusy(`char-sheet:${characterId}`);
    return;
  }
  pushLog({ step: "视觉守门", message: `角色「${character.name}」三视图重新生成开始…`, level: "info", at: Date.now() });
  try {
    await regenerateCharacterSheet(outputDir.value, current, { character, imageCfg });
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: `角色「${character.name}」三视图已重新生成`, level: "success", at: Date.now() });
  } catch (e) {
    charErrors.value[characterId] = visualBibleErrorMessage(e, {
      imageModel: imageCfg.model,
      visionModel: activeConfig("vision")?.model,
    });
    clearCharBusy(`char-sheet:${characterId}`);
    busyKey.value = "";
  }
}

/**
 * 重新生成角色描述（imagePrompt / threeViewPrompt），强制绿幕背景。
 * 适用：旧版 LLM 提取时把背景写死成"plain solid <色> background"，与绿幕后缀冲突，
 *       AI 按旧色画底色，导致抠图困难。点击后会让 LLM 重新生成描述，并提示
 *       「需重新生成三视图/立绘」以让图像按新绿幕 prompt 出来。
 */
async function regenerateCharacterDesc(characterId: string): Promise<void> {
  const current = bible.value;
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!current || !outputDir.value || !character) {
    pushLog({ step: "视觉守门", message: "角色描述重新生成未执行：视觉守门数据或输出目录不可用，请先创建草稿", level: "warn", at: Date.now() });
    return;
  }
  const visionCfg = activeConfig("vision") ?? activeConfig("llm");
  if (!visionCfg?.apiKey) {
    charErrors.value[characterId] = t("重新生成角色描述需要配置视觉或文本 API");
    return;
  }
  markCharBusy(`char-desc:${characterId}`);
  charErrors.value[characterId] = "";
  pushLog({ step: "视觉守门", message: `角色「${character.name}」描述重新生成开始…`, level: "info", at: Date.now() });
  try {
    const { imagePrompt, threeViewPrompt } = await regenerateCharacterDescription(visionCfg, character);
    const { card: updatedCard } = await persistRegeneratedCharacterDescription(
      outputDir.value,
      current,
      characterId,
      character,
      imagePrompt,
      threeViewPrompt,
    );
    // 同步到 projectState.lastResult.cards.characters —— 否则 buildImageTasks 还会用旧 prompt
    const lastResult = projectState.lastResult;
    if (lastResult?.cards?.characters) {
      const idx = lastResult.cards.characters.findIndex((c) => c.id === characterId);
      if (idx >= 0) {
        lastResult.cards.characters.splice(idx, 1, updatedCard);
      }
    }
    // #1406：imagePrompt/threeViewPrompt 已改（计入指纹），必须刷新指纹，否则批准撞 stale
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({
      step: "视觉守门",
      message: `角色「${character.name}」描述已重新生成（强制绿幕），需重新生成三视图`,
      level: "success",
      at: Date.now(),
    });
  } catch (e) {
    charErrors.value[characterId] = visualBibleErrorMessage(e, {
      visionModel: visionCfg.model,
    });
    clearCharBusy(`char-desc:${characterId}`);
    busyKey.value = "";
  }
}

/** 同步当前卡片：视觉守门条目按老 id 存、重提换 id 后全员 missing 时，一键按当前卡片补建＋移除多余条目 */
async function syncCharactersWithCards(): Promise<void> {
  const current = bible.value;
  const cards = projectState.lastResult?.cards;
  if (!current || !outputDir.value || !cards?.characters.length) return;
  const imageCfg = activeConfig("image");
  const missing = cards.characters.filter((c) => !current.characters[c.id]);
  const cardIds = new Set(cards.characters.map((c) => c.id));
  const extra = Object.keys(current.characters).filter((id) => !cardIds.has(id));
  if (!missing.length && !extra.length) {
    pushLog({ step: "视觉守门", message: "视觉守门条目与当前卡片已同步，无需操作", level: "success", at: Date.now() });
    return;
  }
  // 只有需要补建三视图（调图像 API）时才要求图像配置；仅移除多余条目时不需要
  if (missing.length && !imageCfg?.apiKey) {
    approvalError.value = t("同步需要配置图像生成 API（为缺失角色生成三视图）");
    return;
  }
  // 名单片段带中文顿号，单独拼好后再交给 t() 插值（保持原文案与格式不变）
  const missingNames = `${missing.slice(0, 5).map((c) => c.name || c.id).join("、")}${missing.length > 5 ? "…" : ""}`;
  const extraNames = `${extra.slice(0, 5).join("、")}${extra.length > 5 ? "…" : ""}`;
  if (!(await confirmDialog({
    title: t("视觉守门与当前卡片不同步：缺失 {missing} 个角色条目（{missingNames}）{extraPart}。将按当前卡片补建三视图（调用图像 API）、移除多余条目，已确认项不受影响。继续吗？", {
      missing: missing.length,
      missingNames,
      extraPart: extra.length ? t("，多余 {extra} 个旧条目（{extraNames}）", { extra: extra.length, extraNames }) : "",
    }),
    tone: "danger",
  }))) return;
  busyKey.value = "sync-cards";
  approvalError.value = "";
  vbAbort.value = false;
  startRunActivity({ key: VB_SYNC_KEY, label: t("同步当前卡片"), page: "generate", total: missing.length });
  pushLog({
    step: "视觉守门",
    message: `同步开始：缺失 ${missing.length} 个条目待补建${extra.length ? `，多余 ${extra.length} 个待移除` : ""}…`,
    level: "info",
    at: Date.now(),
  });
  try {
    const refs: Record<string, VisualBibleImageInput> = {};
    for (const [id, pending] of Object.entries(pendingCharImages.value)) {
      refs[id] = imageInput(pending.dataB64, pending.mime);
    }
    const r = await syncBibleCharactersWithCards(outputDir.value, current, {
      characters: cards.characters,
      imageCfg,
      characterReferences: refs,
      isAborted: () => vbAbort.value,
      onProgress: (done, total) => {
        createProgress.value = { phase: "threeview", done, total };
        updateRunActivity(VB_SYNC_KEY, { done, total });
      },
    });
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({
      step: "视觉守门",
      message: `${vbAbort.value ? "同步已中断" : "同步完成"}：补建 ${r.added.length} 个三视图条目${r.adopted.length ? `（其中 ${r.adopted.length} 个复用孤儿文件免生成：${r.adopted.join("、")}）` : ""}，移除多余 ${r.removed.length} 个`
        + `${r.failed.length ? `，失败 ${r.failed.length} 个（${r.failed.map((f) => `${f.name}：${f.reason.slice(0, 60)}`).join("；")}）` : ""}`
        + "；被移除 id 的旧人物图孤儿请用素材页「清理无效素材」收尾",
      level: vbAbort.value || r.failed.length ? "warn" : "success",
      at: Date.now(),
    });
    if (r.failed.length) {
      approvalError.value = r.failed.map((f) => `${f.name}：${f.reason}`).join("；");
    }
  } catch (e) {
    approvalError.value = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
  } finally {
    busyKey.value = "";
    createProgress.value = null;
    finishRunActivity(VB_SYNC_KEY);
  }
}

/** 全局重新生成＝全量重建：逐个角色「LLM 重写描述 ＋ 重画三视图」，覆盖现有版本并打回待确认，
 * 下游人物图同步作废。_prompt 与图片一起重做_，这正是这个按钮的语义。 */
async function regenerateAllCharacters(): Promise<void> {
  const imageCfg = activeConfig("image");
  if (!imageCfg?.apiKey) {
    approvalError.value = t("全局重新生成需要配置图像生成 API");
    return;
  }
  const visionCfg = activeConfig("vision") ?? activeConfig("llm");
  if (!visionCfg?.apiKey) {
    approvalError.value = t("全局重新生成需要配置视觉或文本 API（重写角色描述用）");
    return;
  }
  busyKey.value = "regenerate-all";
  approvalError.value = "";
  vbAbort.value = false;
  const n = characters.value.length;
  const limit = Math.max(1, concurrencyFor(imageCfg, "image"));
  if (!(await confirmDialog({ title: t("全局重新生成将为 {n} 个角色重写描述（LLM）＋重画三视图（图像），{limit} 个一组并行，覆盖现有版本并打回待确认，下游人物图同步作废。约 {n} 次文本调用＋{n} 张图片费用。继续吗？", { n, limit }), tone: "danger" }))) {
    busyKey.value = "";
    return;
  }
  // 确认之后才登记全局运行态：取消时提前 return，不会留下一个永远「运行中」的僵尸条目
  startRunActivity({ key: VB_REGEN_KEY, label: t("全局重新生成"), page: "generate", total: n });
  pushLog({
    step: "视觉守门",
    message: `全局重新生成开始：${n} 个角色重写描述＋重画三视图（${limit} 并发）…`,
    level: "info",
    at: Date.now(),
  });
  createProgress.value = { phase: "threeview", done: 0, total: n };
  try {
    // 批量：API 调用并行、清单一次提交（逐个调单字符接口再并行会互相覆盖丢更新）
    const r = await regenerateAllCharacterSheets(outputDir.value!, bible.value!, {
      characters: characters.value,
      imageCfg,
      visionCfg,
      concurrency: limit,
      isAborted: () => vbAbort.value,
      onProgress: (done) => {
        createProgress.value = { phase: "threeview", done, total: n };
        updateRunActivity(VB_REGEN_KEY, { done, total: n });
      },
    });
    // 同步内存卡片（后续管线用新描述）
    const lastResult = projectState.lastResult;
    if (lastResult?.cards?.characters) {
      const updatedById = new Map(r.updatedCards.map((c) => [c.id, c]));
      for (let i = 0; i < lastResult.cards.characters.length; i++) {
        const u = updatedById.get(lastResult.cards.characters[i].id);
        if (u) lastResult.cards.characters.splice(i, 1, u);
      }
    }
    // #1406：全局重生成改了 prompt（计入指纹），刷新指纹避免批准撞 stale
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({
      step: "视觉守门",
      message: `${vbAbort.value ? "全局重新生成已中断" : "全局重新生成完成"}：成功 ${r.ok.length} 个${r.failed.length ? `，失败 ${r.failed.length} 个（${r.failed.map((f) => `${f.name}：${f.reason.slice(0, 60)}`).join("；")}）` : ""}（已重做的描述＋三视图均待确认）`,
      level: vbAbort.value || r.failed.length ? "warn" : "success",
      at: Date.now(),
    });
    if (r.failed.length) approvalError.value = r.failed.map((f) => `${f.name}：${f.reason}`).join("；");
  } catch (e) {
    approvalError.value = visualBibleErrorMessage(e, { imageModel: imageCfg.model, visionModel: visionCfg.model });
  } finally {
    busyKey.value = "";
    createProgress.value = null;
    finishRunActivity(VB_REGEN_KEY);
  }
}

async function acceptCharacter(characterId: string): Promise<void> {
  const current = bible.value;
  if (!current || !outputDir.value) {
    pushLog({ step: "视觉守门", message: "确认角色未执行：视觉守门数据或输出目录不可用", level: "warn", at: Date.now() });
    return;
  }
  markCharBusy(`char-accept:${characterId}`);
  charErrors.value[characterId] = "";
  const t0 = Date.now();
  pushLog({ step: "视觉守门", message: `角色「${characters.value.find((c) => c.id === characterId)?.name ?? characterId}」确认开始…`, level: "info", at: Date.now() });
  try {
    await acceptCharacterSheet(outputDir.value, current, characterId);
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: `角色「${characters.value.find((c) => c.id === characterId)?.name ?? characterId}」三视图已确认（用时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`, level: "success", at: Date.now() });
  } catch (e) {
    charErrors.value[characterId] = visualBibleErrorMessage(e, {
      imageModel: activeConfig("image")?.model,
      visionModel: activeConfig("vision")?.model,
    });
    clearCharBusy(`char-accept:${characterId}`);
    busyKey.value = "";
  }
}

async function approve(): Promise<void> {
  const current = bible.value;
  const novel = projectState.novel;
  if (!current || !novel || !outputDir.value) return;
  busyKey.value = "approve";
  approvalError.value = "";
  try {
    await approveVisualBible(outputDir.value, current, {
      novel,
      characters: characters.value,
    });
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: t("视觉守门已批准，开始续跑剩余阶段"), level: "success", at: Date.now() });
    emit("approve");
  } catch (e) {
    if (isPostPublishCleanupFailure(e)) {
      // #1445：清单已 approved 落盘、pendingInvalidation 已删，仅发布后缓存清理失败。
      // 不能把这当成「批准失败」——否则 UI 与磁盘态矛盾、旧立绘清理被永久跳过且无重试入口。
      // 按成功态处理：刷新校验、继续续跑，并提示待清理可走素材页。
      await refreshApprovalValidation();
      await afterMutation();
      pushLog({
        step: "视觉守门",
        message: t("视觉守门清单已批准并落盘；部分旧缓存待清理（可在素材页「清理无效素材」收尾）"),
        level: "warn",
        at: Date.now(),
      });
      emit("approve");
    } else {
      approvalError.value = visualBibleErrorText(e, {
        imageModel: activeConfig("image")?.model,
        visionModel: activeConfig("vision")?.model,
      });
    }
  } finally {
    busyKey.value = "";
  }
}

function characterSheetPath(characterId: string): string {
  const stored = bible.value?.characters[characterId]?.threeViewPath;
  return vbPath(stored);
}

function characterSourcePath(characterId: string): string {
  const stored = bible.value?.characters[characterId]?.sourceReferencePath;
  return vbPath(stored);
}

function characterNeedsRegeneration(characterId: string): boolean {
  const character = bible.value?.characters[characterId];
  if (!character) return true;
  return character.sourceRevision !== character.sheetSourceRevision;
}

/** 角色的服装三视图锚点列表（合并卡片服装名，便于展示）。
 * 以卡片服装为准全量列出：已有锚点的显示图，没有的显示"未生成"＋生成入口，
 * 避免新增服装/同步漏建时面板上完全不可见、无处重建。 */
function costumeSheetsFor(characterId: string): { costumeId: string; name: string; inCard: boolean; sheet?: import("../core/types").VisualBibleCostumeSheet }[] {
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!character) return [];
  const sheets = bible.value?.characters[characterId]?.costumeSheets ?? {};
  const rows: { costumeId: string; name: string; inCard: boolean; sheet?: import("../core/types").VisualBibleCostumeSheet }[] = [];
  const seen = new Set<string>();
  // 只列**会产生换装立绘**的服装（角色图片档位预算，见 core/figureBudget.ts）：
  // 次要角色/路人的第 2 套起服装本就不生成换装图，列出来只会显示"未生成"并诱导用户点重建，
  // 白花一张三视图的钱买一张没人用的图。超出预算的套数由 costumeSheetsSkipped 如实说明。
  const budgeted = new Set(figureCostumeEntries(character, { detail: "full", threeView: true }).map((ct) => ct.id));
  for (const ct of character.costumes ?? []) {
    if (!budgeted.has(ct.id)) continue;
    seen.add(ct.id);
    rows.push({ costumeId: ct.id, name: ct.name, inCard: true, sheet: sheets[ct.id] });
  }
  // 兜底：锚点存在但卡片已无此服装（旧残留，待全局重建清理），只展示不给重建入口
  for (const [costumeId, sheet] of Object.entries(sheets)) {
    if (!seen.has(costumeId)) rows.push({ costumeId, name: costumeId, inCard: false, sheet });
  }
  return rows;
}

/** 超出该角色图片档位、不会生成换装立绘的服装套数（面板如实说明，而不是显示成「未生成」） */
function costumeSheetsSkipped(characterId: string): number {
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!character) return 0;
  const total = character.costumes?.length ?? 0;
  return Math.max(0, total - figureCostumeEntries(character, { detail: "full", threeView: true }).length);
}

function characterCostumeSheetPath(characterId: string, costumeId: string): string {
  const stored = bible.value?.characters[characterId]?.costumeSheets?.[costumeId]?.threeViewPath;
  return vbPath(stored);
}

/** 单独重生成某套服装的三视图锚点 */
async function regenCostumeSheet(characterId: string, costumeId: string): Promise<void> {
  const current = bible.value;
  const imageCfg = activeConfig("image");
  const character = characters.value.find((candidate) => candidate.id === characterId);
  if (!current || !outputDir.value || !character) {
    pushLog({ step: "视觉守门", message: "服装三视图重新生成未执行：视觉守门数据或输出目录不可用，请先创建草稿", level: "warn", at: Date.now() });
    return;
  }
  if (!imageCfg?.apiKey) {
    charErrors.value[characterId] = t("重新生成服装三视图需要配置图像生成 API");
    return;
  }
  const costumeName = character.costumes?.find((ct) => ct.id === costumeId)?.name ?? costumeId;
  const hasSheet = !!current.characters[characterId]?.costumeSheets?.[costumeId];
  markCharBusy(`char-sheet-ct:${characterId}:${costumeId}`);
  charErrors.value[characterId] = "";
  if (!(await confirmDialog({
    title: hasSheet
      ? t("重新生成「{name}」的「{costume}」三视图？将覆盖当前版本（角色打回待确认；仅作废该服装锚点图，不影响表情/动作/其它服装立绘），并产生 1 张图片费用。", { name: character.name, costume: costumeName })
      : t("生成「{name}」的「{costume}」三视图？该服装暂无锚点（角色打回待确认；仅作废该服装锚点图，不影响表情/动作/其它服装立绘），并产生 1 张图片费用。", { name: character.name, costume: costumeName }),
    tone: "danger",
  }))) {
    clearCharBusy(`char-sheet-ct:${characterId}:${costumeId}`);
    return;
  }
  pushLog({ step: "视觉守门", message: `角色「${character.name}」服装「${costumeName}」三视图重新生成开始…`, level: "info", at: Date.now() });
  try {
    await regenerateCostumeSheetApi(outputDir.value, current, { character, imageCfg, costumeId });
    // #1406：服装锚点 revision/prompt 计入指纹，刷新后批准才不会撞 stale
    await refreshFingerprint();
    await refreshApprovalValidation();
    await afterMutation();
    pushLog({ step: "视觉守门", message: `角色「${character.name}」服装「${costumeName}」三视图已重新生成`, level: "success", at: Date.now() });
  } catch (e) {
    charErrors.value[characterId] = visualBibleErrorMessage(e, {
      imageModel: imageCfg.model,
      visionModel: activeConfig("vision")?.model,
    });
    clearCharBusy(`char-sheet-ct:${characterId}:${costumeId}`);
    busyKey.value = "";
  }
}
</script>

<template>
  <div class="vb-panel">
    <div class="card">
      <div class="card-head">
        <div>
          <h3>{{ t("视觉守门确认") }}</h3>
          <p class="vb-sub">{{ t("图像生成前的统一风格与角色三视图门禁。") }}</p>
        </div>
        <div class="row" style="justify-content: flex-end">
          <button v-if="canAbortVb" class="btn danger small" :title="t('中断正在进行的批量操作（当前请求完成后停止调度后续）')" @click="requestVbAbort">{{ t("中断") }}</button>
          <span class="tag" :class="bible?.status === 'approved' ? 'ok' : bible?.status === 'stale' ? 'err' : 'warn'">{{ bibleStatusLabel }}</span>
          <span v-if="bibleNeedsReview" class="tag warn">{{ t("待确认") }}</span>
        </div>
      </div>

      <div v-if="!hasCards" class="vb-empty">
        <p>{{ t("还没有角色卡片。请先运行文本阶段，生成角色/场景/物品卡。") }}</p>
        <button class="btn" :disabled="runLocked" @click="emit('prepare')">{{ t("运行文本阶段") }}</button>
      </div>

      <template v-else-if="!bible">
        <div class="vb-section">
          <div class="vb-section-title">{{ t("选择风格来源") }}</div>
          <div class="vb-source-grid">
            <label class="vb-source-option" :class="{ active: styleSource === 'reference_image' }">
              <input type="radio" v-model="styleSource" value="reference_image" />
              <span class="vb-source-name">{{ t("上传参考图") }}</span>
              <span class="vb-source-desc">{{ t("由图像识别分析，并直接作为全局风格参考") }}</span>
            </label>
            <label class="vb-source-option" :class="{ active: styleSource === 'novel_analysis' }">
              <input type="radio" v-model="styleSource" value="novel_analysis" />
              <span class="vb-source-name">{{ t("整本小说分析") }}</span>
              <span class="vb-source-desc">{{ t("文本 LLM 分析全书，再生成无角色风格示例图") }}</span>
            </label>
          </div>

          <div v-if="styleSource === 'reference_image'" class="vb-upload-row">
            <button class="btn secondary small" :disabled="runLocked" @click="pickStyleFile">
              {{ pendingStyleImage ? t("更换参考图") : t("选择风格参考图") }}
            </button>
            <span v-if="pendingStyleImage" class="tag ok">{{ t("已选择") }}</span>
            <img v-if="pendingStyleImage" :src="pendingStyleImage.dataUrl" :alt="t('风格参考图')" class="vb-preview-img" />
            <input ref="styleFileInput" type="file" accept="image/png,image/jpeg,image/webp" style="display: none" @change="onStyleFileChange" />
          </div>

          <p v-if="createError" class="vb-error">{{ createError }}</p>
          <p v-if="createProgress && createProgress.total > 0" class="vb-progress" style="font-size: 12px; color: var(--text-dim); margin: 4px 0">
            {{ createProgress.phase === "style" ? t("整本小说风格分析") : t("角色三视图生成") }}：{{ createProgress.done }}/{{ createProgress.total }}
          </p>
          <div class="vb-actions">
            <button class="btn" :disabled="!canCreateDraft" @click="createDraft">
              <span v-if="creating" class="spinner" />
              {{ creating ? t("生成草稿中…") : t("创建视觉守门草稿") }}
            </button>
          </div>
        </div>
      </template>

      <template v-else>
        <div class="vb-section">
          <div class="vb-section-title">
            {{ t("全局风格") }}
            <span class="tag">{{ bible.styleSource === "reference_image" ? t("上传参考图") : t("整本小说分析") }}</span>
          </div>
          <div class="vb-style-grid">
              <div class="vb-preview-block">
                <div class="vb-preview-label">{{ t("风格参考 / 示例") }}</div>
                <div
                  class="vb-thumb"
                  :class="{ missing: !stylePreviewSrc }"
                  v-bind="thumbA11y(stylePreviewSrc, t('风格参考'))"
                  @click="stylePreviewSrc && openPreview(stylePreviewSrc, t('风格参考'))"
                >
                  <img v-if="pendingStyleImage" :src="pendingStyleImage.dataUrl" :alt="t('待替换参考')" />
                  <LazyThumb v-else-if="stylePreviewSrc" :path="stylePreviewSrc" :alt="t('风格参考')" />
                  <span v-else>{{ t("未生成") }}</span>
                  <!-- 无图时不能再显示「点击放大」：点了没有反应会让人以为功能坏了 -->
                  <span v-if="stylePreviewSrc" class="thumb-label">{{ t("点击放大") }}</span>
                </div>
              </div>
            <div class="vb-style-form">
              <label class="field">
                <span>{{ t("风格描述（可编辑）") }}</span>
                <textarea v-model="styleDescriptionText" rows="4" :placeholder="t('英文风格 prompt 后缀')" />
              </label>
              <div class="row">
                <button class="btn small" :disabled="runLocked" @click="saveStyleDescription">{{ t("保存风格") }}</button>
                <button class="btn secondary small" :disabled="runLocked" @click="rewriteStyle">{{ t("AI 重写") }}</button>
                <button
                  v-if="staleArtifacts && staleArtifacts.files > 0"
                  class="btn ghost small"
                  :disabled="runLocked || purgeBusy"
                  :title="t('每次重跑守门都会留下带旧修订号的产物，清单已不再引用；只删除这些，当前引用的图不动')"
                  @click="purgeStaleArtifacts"
                >{{ purgeBusy ? t("清理中…") : t("清理旧修订产物（{n} 张 / {mb} MB）", { n: staleArtifacts.files, mb: (staleArtifacts.bytes / 1048576).toFixed(1) }) }}</button>
                <button
                  v-if="bible.styleSource === 'novel_analysis'"
                  class="btn secondary small"
                  :disabled="runLocked"
                  @click="regenerateSample"
                >{{ t("重新生成示例") }}</button>
              </div>
              <div class="vb-upload-row">
                <button class="btn ghost small" :disabled="runLocked" @click="pickStyleFile">
                  {{ pendingStyleImage ? t("更换已选图片") : t("上传参考图（替换全局风格）") }}
                </button>
                <button v-if="pendingStyleImage" class="btn small" :disabled="runLocked" @click="replaceStyleFromUpload">
                  {{ t("应用替换") }}
                </button>
              </div>
              <input
                ref="styleFileInput"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                style="display: none"
                @change="onStyleFileChange"
              />
              <p v-if="styleError" class="vb-error">{{ styleError }}</p>
            </div>
          </div>
        </div>

        <div class="vb-section">
          <div class="vb-section-title">
            {{ t("角色三视图") }}
            <span class="vb-section-hint">{{ characters.length }} {{ t("个主角色") }}</span>
            <span class="vb-section-actions">
              <button
                class="btn secondary small"
                :disabled="runLocked"
                :title="t('重跑提取后角色 id 变化导致条目对不上时用：按当前卡片补建缺失条目、移除多余条目')"
                @click="syncCharactersWithCards"
              >
                <span v-if="busyKey === 'sync-cards'" class="spinner" />
                {{ t("同步当前卡片") }}
              </button>
              <button class="btn small" :disabled="runLocked" :title="t('全部角色：LLM 重写描述＋重画三视图，覆盖现有版本并打回待确认，下游人物图同步作废')" @click="regenerateAllCharacters">
                <span v-if="busyKey === 'regenerate-all'" class="spinner" />
                {{ t("全局重新生成") }}
              </button>
            </span>
          </div>
          <div v-for="row in characters" :key="row.id" class="vb-character-row">
            <div class="vb-character-head">
              <div>
                <span class="asset-name">{{ row.name }}</span>
                <span class="tag" :class="bible.characters[row.id]?.approved ? 'ok' : 'warn'">
                  {{ bible.characters[row.id]?.approved ? t("已确认") : t("待确认") }}
                </span>
                <span v-if="bible.characters[row.id]?.sourceReferencePath" class="tag ok">{{ t("有参考图") }}</span>
                <span v-if="characterNeedsRegeneration(row.id)" class="tag err">{{ t("需重新生成") }}</span>
              </div>
              <div class="vb-character-actions">
                <button class="btn small" :disabled="charRowLocked || isCharBusyFor(row.id)" @click="regenerateCharacter(row.id)">
                  <span v-if="charBusy.has(`char-sheet:${row.id}`)" class="spinner" />
                  {{ t("重新生成三视图") }}
                </button>
                <button
                  class="btn secondary small"
                  :disabled="charRowLocked || isCharBusyFor(row.id) || characterNeedsRegeneration(row.id)"
                  @click="acceptCharacter(row.id)"
                >{{ t("确认此角色") }}</button>
              </div>
            </div>
            <div class="vb-character-body vb-character-body--hero">
              <div class="vb-preview-block vb-hero">
                <div class="vb-preview-label">{{ t("三视图") }}</div>
                <div
                  class="vb-thumb"
                  :class="{ missing: !characterSheetPath(row.id) }"
                  v-bind="thumbA11y(characterSheetPath(row.id), `${row.name} · ${t('三视图')}`)"
                  @click="characterSheetPath(row.id) && openPreview(characterSheetPath(row.id), `${row.name} · ${t('三视图')}`)"
                >
                  <LazyThumb v-if="characterSheetPath(row.id)" :path="characterSheetPath(row.id)" :alt="t('三视图')" />
                  <span v-else>{{ t("未生成") }}</span>
                  <!-- 无图时不能再显示「点击放大」：点了没有反应会让人以为功能坏了 -->
                  <span v-if="characterSheetPath(row.id)" class="thumb-label">{{ t("点击放大") }}</span>
                </div>
              </div>
              <div class="vb-preview-block">
                <div class="vb-preview-label">{{ t("上传参考") }}</div>
                <div class="vb-thumb" :class="{ missing: !characterSourcePath(row.id) && !pendingCharImages[row.id] }">
                  <img v-if="pendingCharImages[row.id]" :src="pendingCharImages[row.id].dataUrl" :alt="t('待替换参考')" />
                  <LazyThumb v-else-if="characterSourcePath(row.id)" :path="characterSourcePath(row.id)" :alt="t('角色参考')" />
                  <span v-else>{{ t("未上传") }}</span>
                </div>
                <button class="btn ghost small" :disabled="runLocked" @click="pickCharacterFile(row.id)">
                  {{ pendingCharImages[row.id] ? t("更换已选") : t("上传 / 替换") }}
                </button>
                <button
                  v-if="pendingCharImages[row.id]"
                  class="btn small"
                  :disabled="runLocked"
                  @click="replaceCharacterFromUpload(row.id)"
                >{{ t("应用参考图") }}</button>
              </div>
            </div>
            <div v-if="costumeSheetsFor(row.id).length" class="vb-fold">
              <div class="vb-fold-summary">
                {{ t("服装三视图锚点（换装用）") }}
                <span class="vb-section-hint">{{ costumeSheetsFor(row.id).length }}{{ t("套") }}</span>
                <span v-if="costumeSheetsSkipped(row.id)" class="vb-section-hint">{{ t("（另有 {n} 套超出该角色图片档位，不生成换装图）", { n: costumeSheetsSkipped(row.id) }) }}</span>
              </div>
              <div class="vb-costume-grid">
                <div v-for="cs in costumeSheetsFor(row.id)" :key="cs.costumeId" class="vb-costume-cell">
                  <div
                    class="vb-thumb"
                    :class="{ missing: !characterCostumeSheetPath(row.id, cs.costumeId) }"
                    v-bind="thumbA11y(characterCostumeSheetPath(row.id, cs.costumeId), `${row.name} · ${cs.name} ${t('三视图')}`)"
                    @click="characterCostumeSheetPath(row.id, cs.costumeId) && openPreview(characterCostumeSheetPath(row.id, cs.costumeId), `${row.name} · ${cs.name} ${t('三视图')}`)"
                  >
                    <LazyThumb v-if="characterCostumeSheetPath(row.id, cs.costumeId)" :path="characterCostumeSheetPath(row.id, cs.costumeId)" :alt="`${cs.name} ${t('三视图')}`" />
                    <span v-else>{{ t("未生成") }}</span>
                  </div>
                  <div class="vb-costume-meta">
                    <span class="asset-name">{{ cs.name }}</span>
                    <span v-if="!cs.sheet" class="tag warn">{{ t("未生成") }}</span>
                    <button v-if="cs.inCard" class="btn ghost small" :disabled="charRowLocked || isCharBusyFor(row.id)" @click="regenCostumeSheet(row.id, cs.costumeId)">
                      <span v-if="charBusy.has(`char-sheet-ct:${row.id}:${cs.costumeId}`)" class="spinner" />
                      {{ cs.sheet ? t("重新生成") : t("生成") }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div class="vb-fold">
              <div class="vb-fold-summary">{{ t("三视图提示词") }}</div>
              <div class="vb-prompt-body">
                <code>{{ bible.characters[row.id]?.prompt || t("暂无") }}</code>
                <button
                  class="btn ghost small"
                  :disabled="charRowLocked || isCharBusyFor(row.id)"
                  :title="t('旧版 LLM 提取时把背景写死成其他颜色时使用，会强制改成纯绿幕')"
                  @click="regenerateCharacterDesc(row.id)"
                >
                  <span v-if="charBusy.has(`char-desc:${row.id}`)" class="spinner" />
                  {{ t("重新生成描述") }}
                </button>
              </div>
            </div>
            <p v-if="charErrors[row.id]" class="vb-error">{{ charErrors[row.id] }}</p>
          </div>
        </div>

        <div class="vb-approval-bar">
          <div>
            <div v-if="approvalErrors.length" class="vb-error">
              {{ localizedApprovalErrors.join("；") }}
            </div>
            <p v-else class="vb-sub">{{ resumeHint }}</p>
            <p v-if="approvalError" class="vb-error">{{ approvalError }}</p>
          </div>
          <div class="row" style="justify-content: flex-end">
            <button
              class="btn secondary small"
              :disabled="runLocked"
              :title="t('把视觉守门指纹对齐到当前卡片/风格输入（改完输入后无需切页重进）')"
              @click="refreshFingerprintManually"
            >
              <span v-if="busyKey === 'refresh-fp'" class="spinner" />
              {{ t("刷新指纹") }}
            </button>
            <button class="btn" :disabled="!canApprove" @click="approve">
              <span v-if="busyKey === 'approve'" class="spinner" />
              {{ busyKey === "approve" ? t("正在批准…") : t("批准并续跑生成") }}
            </button>
          </div>
        </div>
      </template>
    </div>

    <input ref="charFileInput" type="file" accept="image/png,image/jpeg,image/webp" style="display: none" @change="onCharFileChange" />

    <!-- #1617：AssetPreview 必须放在 vb-panel 内部——与根 div 平级会让组件变成多根 Fragment，
         外部传入的 class（如 mt-4）无法被自动继承（Vue 警告 + 视觉守门面板丢失上边距）。 -->
    <AssetPreview
      v-if="preview"
      :path="preview.path"
      :label="preview.label"
      @close="preview = null"
    />
  </div>
</template>
