import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVoice } from "../src/core/voice";
import type { ApiConfig, CharacterCard, ChapterScript, VoiceProfile } from "../src/core/types";
import { configState, sanitizeVoiceLibrary, voiceLibraryFor } from "../src/stores/config";
import { tauri, type HttpResult } from "../src/utils/tauri";

interface SpeechRequest {
  url: string;
  voice: string;
  input: string;
}

interface VoiceRuntime {
  configs: ApiConfig[];
  profiles?: VoiceProfile[];
  reply: (request: SpeechRequest) => HttpResult;
}

function ttsConfig(id: string, voices = ["alloy"]): ApiConfig {
  return {
    id, name: id, baseUrl: `https://${id}.example.com/v1`, apiKey: "offline-test-key",
    model: "tts-1", adapter: "openai-tts", extra: { voiceLibrary: voices },
  };
}

function character(voiceName: string): CharacterCard {
  return {
    id: "hero", name: "Hero", appearance: "", clothing: "", personality: "", voiceDesc: "",
    imagePrompt: "", color: "#fff", voiceName,
  };
}

function chapter(lines: ChapterScript["scenes"][number]["lines"]): ChapterScript {
  return {
    chapter: 0, title: "Test",
    scenes: [{ id: "s1", location: "", atmosphere: "", time: "", bgPrompt: "", itemEvents: [], figures: [], lines }],
  };
}

function audioResponse(request: SpeechRequest): HttpResult {
  return {
    status: 200, contentType: "audio/mpeg",
    bodyBase64: Buffer.from(JSON.stringify(request)).toString("base64"),
  };
}

function speechError(status: number, message: string): HttpResult {
  return {
    status, contentType: "application/json",
    bodyBase64: Buffer.from(JSON.stringify({ error: { message } })).toString("base64"),
  };
}

async function emittedVoice(path: string): Promise<string> {
  const bytes = await tauri.readFileBase64(path);
  return (JSON.parse(Buffer.from(bytes, "base64").toString("utf8")) as SpeechRequest).voice;
}

async function withVoiceRuntime(
  runtime: VoiceRuntime,
  scenario: (cacheRoot: string, requests: SpeechRequest[]) => Promise<void>,
): Promise<void> {
  const directory = (await mkdtemp(join(tmpdir(), "novelforge-remaining-voice-"))).replace(/\\/g, "/");
  const originalHttp = tauri.http;
  const originalPresets = configState.presets;
  const originalProfiles = configState.voiceProfiles;
  const requests: SpeechRequest[] = [];
  configState.presets = [{
    id: "remaining-voice-test", name: "Remaining voice regression",
    channels: { llm: [], vision: [], image: [], tts: runtime.configs },
    active: { llm: "", vision: "", image: "", tts: runtime.configs[0].id },
  }];
  configState.voiceProfiles = runtime.profiles ?? [];
  tauri.http = async (request) => {
    const body = JSON.parse(request.body ?? "{}") as { voice: string; input: string };
    const speech = { url: request.url, voice: body.voice, input: body.input };
    requests.push(speech);
    return runtime.reply(speech);
  };
  try {
    await scenario(`${directory}/.novel2vn/cache`, requests);
  } finally {
    tauri.http = originalHttp;
    configState.presets = originalPresets;
    configState.voiceProfiles = originalProfiles;
    await rm(directory, { recursive: true, force: true });
  }
}

async function testIndependentChannelAuthFailurePreservesHealthyNarration(): Promise<void> {
  const main = ttsConfig("healthy-main");
  const independent = ttsConfig("broken-clone");
  const hero = { ...character("alloy"), voiceProfileId: "clone-profile" };
  const profile: VoiceProfile = {
    id: "clone-profile", name: "Hero", provider: "minimax", ttsConfigId: independent.id,
    voiceId: "hero-clone", status: "ready", revision: 1, createdAt: new Date(0).toISOString(),
  };
  const script = chapter([
    { type: "dialogue", characterId: hero.id, text: "The cloned character speaks first." },
    { type: "narration", text: "The healthy narrator must still speak." },
  ]);
  await withVoiceRuntime({
    configs: [main, independent], profiles: [profile],
    reply: (request) => request.url.startsWith(independent.baseUrl)
      ? speechError(401, "Unauthorized") : audioResponse(request),
  }, async (cacheRoot) => {
    const generated = await generateVoice(main, [script], [hero], cacheRoot, () => {}, 1, true);
    assert(generated.vocal.ch0_s1_1, "a failed cloned-voice account must not stop the healthy narrator");
    assert.equal(await emittedVoice(generated.vocal.ch0_s1_1), "alloy");
    assert.deepEqual(generated.failed.map((failure) => failure.id), ["vocal_ch0_s1_0"]);
  });
}

async function testCloneAndNarratorSharingConfigStopAsOneChannel(): Promise<void> {
  const cfg = ttsConfig("shared-profile-channel");
  const hero = { ...character("alloy"), voiceProfileId: "shared-channel-profile" };
  const profile: VoiceProfile = {
    id: "shared-channel-profile", name: "Hero on the main account", provider: "minimax", ttsConfigId: cfg.id,
    voiceId: "hero-clone", status: "ready", revision: 1, createdAt: new Date(0).toISOString(),
  };
  const script = chapter([
    { type: "dialogue", characterId: hero.id, text: "The cloned voice shares the main TTS account." },
    { type: "narration", text: "The narrator uses the same failed account." },
  ]);
  await withVoiceRuntime({
    configs: [cfg], profiles: [profile], reply: () => speechError(401, "Unauthorized"),
  }, async (cacheRoot, requests) => {
    const generated = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1, true);
    assert.equal(requests.length, 1, "a cloned profile and narrator using the same configuration must share account failure state");
    assert.deepEqual(generated.vocal, {});
    assert.deepEqual(generated.failed.map((failure) => failure.id).sort(), ["vocal_ch0_s1_0", "vocal_ch0_s1_1"]);
  });
}

async function testAccountStopRecordsEveryUnfinishedLineAndCanRecover(): Promise<void> {
  const cfg = ttsConfig("account-stop");
  const script = chapter(Array.from({ length: 3 }, (_, index) => ({ type: "narration", text: `Narration ${index}.` })));
  let accountDenied = true;
  await withVoiceRuntime({
    configs: [cfg], reply: (request) => accountDenied ? speechError(401, "Unauthorized") : audioResponse(request),
  }, async (cacheRoot, requests) => {
    const stopped = await generateVoice(cfg, [script], [], cacheRoot, () => {}, 1, true);
    const attemptsBeforeRepair = requests.length;
    accountDenied = false;
    const recovered = await generateVoice(cfg, [script], [], cacheRoot, () => {}, 1);
    assert.deepEqual(stopped.failed.map((failure) => failure.id).sort(), ["vocal_ch0_s1_0", "vocal_ch0_s1_1", "vocal_ch0_s1_2"]);
    assert.equal(attemptsBeforeRepair, 1, "an account-level failure must not dispatch the remaining doomed requests");
    assert.deepEqual(Object.keys(recovered.vocal).sort(), ["ch0_s1_0", "ch0_s1_1", "ch0_s1_2"]);
    assert.equal(recovered.failed.length, 0);
  });
}

async function testMissingVoiceIsTriedOnceForPrebuiltBatch(): Promise<void> {
  const badVoice = "missing-batch-voice";
  const fallback = "usable-batch-voice";
  const cfg = ttsConfig("missing-batch", [fallback, badVoice]);
  const hero = character(badVoice);
  const script = chapter(Array.from({ length: 3 }, (_, index) => ({
    type: "dialogue", characterId: hero.id, text: `Character line ${index}.`,
  })));
  await withVoiceRuntime({
    configs: [cfg], reply: (request) => request.voice === badVoice
      ? speechError(400, "voice id not exist (code 2054)") : audioResponse(request),
  }, async (cacheRoot, requests) => {
    const generated = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1, true);
    assert.equal(Object.keys(generated.vocal).length, 3);
    assert.equal(generated.failed.length, 0);
    assert.equal(requests.filter((request) => request.voice === badVoice).length, 1,
      "prebuilt jobs must stop retrying a voice once this batch discovers it does not exist");
    for (const path of Object.values(generated.vocal)) assert.equal(await emittedVoice(path), fallback);
  });
}

async function testMissingVoiceDoesNotLeakAcrossChannelsOrBatches(): Promise<void> {
  const voice = "temporary-scope-voice";
  const fallback = "usable-scope-voice";
  const first = ttsConfig("first-scope", [fallback, voice]);
  const other = ttsConfig("other-scope", [fallback, voice]);
  const hero = character(voice);
  const script = chapter([{ type: "dialogue", characterId: hero.id, text: "This voice can exist on another account." }]);
  let missingOnFirst = true;
  await withVoiceRuntime({
    configs: [first, other], reply: (request) => missingOnFirst && request.url.startsWith(first.baseUrl) && request.voice === voice
      ? speechError(400, "voice id not exist (code 2054)") : audioResponse(request),
  }, async (cacheRoot) => {
    await generateVoice(first, [script], [hero], cacheRoot, () => {}, 1, true);
    missingOnFirst = false;
    const fromOther = await generateVoice(other, [script], [hero], `${cacheRoot}/other`, () => {}, 1, true);
    const nextBatch = await generateVoice(first, [script], [hero], `${cacheRoot}/next`, () => {}, 1, true);
    assert.deepEqual([
      await emittedVoice(fromOther.vocal.ch0_s1_0),
      await emittedVoice(nextBatch.vocal.ch0_s1_0),
    ], [voice, voice], "voice rejection belongs to one channel in one batch, not to future runs or other providers");
  });
}

async function testReplacementVoiceAuthFailureStopsItsChannel(): Promise<void> {
  const missing = "missing-before-auth";
  const replacement = "replacement-with-invalid-key";
  const cfg = ttsConfig("replacement-auth", [replacement, missing]);
  const hero = character(missing);
  const script = chapter(Array.from({ length: 3 }, (_, index) => ({
    type: "dialogue", characterId: hero.id, text: `Replacement auth line ${index}.`,
  })));
  await withVoiceRuntime({
    configs: [cfg], reply: (request) => request.voice === missing
      ? speechError(400, "voice id not exist (code 2054)") : speechError(401, "Unauthorized"),
  }, async (cacheRoot, requests) => {
    const generated = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1, true);
    assert.deepEqual(requests.map((request) => request.voice), [missing, replacement],
      "an account error from the replacement voice must stop dispatch for the same channel");
    assert.deepEqual(generated.vocal, {});
    assert.deepEqual(generated.failed.map((failure) => failure.id).sort(), ["vocal_ch0_s1_0", "vocal_ch0_s1_1", "vocal_ch0_s1_2"]);
  });
}

async function testInsufficientQuotaDoesNotRetryAsTransientRateLimit(): Promise<void> {
  const cfg = ttsConfig("exhausted-quota");
  const script = chapter([
    { type: "narration", text: "The account has exhausted its quota." },
    { type: "narration", text: "This line must remain recoverable." },
  ]);
  let quotaReported = false;
  await withVoiceRuntime({
    configs: [cfg], reply: () => {
      if (!quotaReported) {
        quotaReported = true;
        return speechError(429, "insufficient_quota");
      }
      // Bound a broken retry implementation to one backoff instead of waiting through its full retry budget.
      return speechError(401, "Unauthorized");
    },
  }, async (cacheRoot, requests) => {
    const generated = await generateVoice(cfg, [script], [], cacheRoot, () => {}, 1, true);
    assert.equal(requests.length, 1, "a 429 insufficient_quota response must stop immediately without a retry");
    assert.deepEqual(generated.vocal, {});
    assert.deepEqual(generated.failed.map((failure) => failure.id).sort(), ["vocal_ch0_s1_0", "vocal_ch0_s1_1"]);
  });
}

async function testRerunReusesReplacementAudioAndProbesOriginalVoiceOnce(): Promise<void> {
  const missing = "recoverable-original-voice";
  const replacement = "cached-replacement-voice";
  const cfg = ttsConfig("replacement-cache", [replacement, missing]);
  const hero = character(missing);
  const script = chapter(Array.from({ length: 3 }, (_, index) => ({
    type: "dialogue", characterId: hero.id, text: `Cached replacement line ${index}.`,
  })));
  let originalAvailable = false;
  await withVoiceRuntime({
    configs: [cfg], reply: (request) => !originalAvailable && request.voice === missing
      ? speechError(400, "voice id not exist (code 2054)") : audioResponse(request),
  }, async (cacheRoot, requests) => {
    const initial = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1, true);
    assert.equal(Object.keys(initial.vocal).length, 3);
    const previousAttempts = requests.length;
    const rerun = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1);
    assert.deepEqual(rerun.vocal, initial.vocal, "non-force reruns must retain already synthesized replacement audio");
    assert.equal(rerun.failed.length, 0);
    assert.deepEqual(requests.slice(previousAttempts).map((request) => request.voice), [missing],
      "a new batch may probe the original voice once, but must not synthesize the cached replacement again");
    originalAvailable = true;
    const recovered = await generateVoice(cfg, [script], [hero], cacheRoot, () => {}, 1);
    for (const path of Object.values(recovered.vocal)) assert.equal(await emittedVoice(path), missing);
    assert.equal(Object.keys(recovered.vocal).length, 3);
    assert.equal(recovered.failed.length, 0);
  });
}

async function testExplicitlyClearedMinimaxLibraryStaysEmpty(): Promise<void> {
  const cfg = { ...ttsConfig("cleared-minimax", []), adapter: "minimax-tts", model: "speech-2.8-hd" };
  assert.deepEqual(sanitizeVoiceLibrary(cfg, []), [], "an explicitly cleared MiniMax library must not be repopulated");
  assert.deepEqual(voiceLibraryFor(cfg), [], "generation must observe the same empty library shown in settings");
}

async function main(): Promise<void> {
  const scenarios = [
    testIndependentChannelAuthFailurePreservesHealthyNarration,
    testCloneAndNarratorSharingConfigStopAsOneChannel,
    testAccountStopRecordsEveryUnfinishedLineAndCanRecover,
    testMissingVoiceIsTriedOnceForPrebuiltBatch,
    testMissingVoiceDoesNotLeakAcrossChannelsOrBatches,
    testReplacementVoiceAuthFailureStopsItsChannel,
    testInsufficientQuotaDoesNotRetryAsTransientRateLimit,
    testRerunReusesReplacementAudioAndProbesOriginalVoiceOnce,
    testExplicitlyClearedMinimaxLibraryStaysEmpty,
  ];
  const failures: string[] = [];
  for (const scenario of scenarios) {
    try {
      await scenario();
      console.log(`PASS ${scenario.name}`);
    } catch (error) {
      failures.push(scenario.name);
      console.error(`FAIL ${scenario.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.equal(failures.length, 0, `remaining voice regressions: ${failures.join(", ")}`);
  console.log("=== remaining voice regression tests passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
