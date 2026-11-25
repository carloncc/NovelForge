import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readAssetMap, updateAssetMap } from "../src/core/assetMap";
import { generateVoice, repairVoiceAssets } from "../src/core/voice";
import type { ApiConfig, ChapterScript, CharacterCard } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri, type HttpResult } from "../src/utils/tauri";

const TEMP_PREFIX = resolve("tests", ".tmp-next-voice-repair-");
const ORIGINAL_VOICE = "repair-original-voice";
const FALLBACK_VOICE = "repair-cached-fallback";
const CFG: ApiConfig = {
  id: "next-voice-repair", name: "Offline repair TTS", baseUrl: "https://voice-repair.example.com/v1",
  apiKey: "offline-test-key", model: "tts-1", adapter: "openai-tts",
  extra: { voiceLibrary: [FALLBACK_VOICE, ORIGINAL_VOICE] },
};
const HERO: CharacterCard = {
  id: "hero", name: "Hero", appearance: "", clothing: "", personality: "", voiceDesc: "",
  imagePrompt: "", color: "#fff", voiceName: ORIGINAL_VOICE,
};
const SCRIPT: ChapterScript = {
  chapter: 0, title: "Repair regression",
  scenes: [{
    id: "s1", location: "", atmosphere: "", time: "", bgPrompt: "", itemEvents: [], figures: [],
    lines: [{ type: "dialogue", characterId: HERO.id, text: "This paid replacement must survive repair." }],
  }],
};
interface SpeechRequest {
  voice: string;
  input: string;
}

function missingVoiceResponse(): HttpResult {
  return {
    status: 400, contentType: "application/json",
    bodyBase64: Buffer.from(JSON.stringify({ error: { message: "voice id not exist (code 2054)" } })).toString("base64"),
  };
}

async function withProject(
  run: (outputDir: string, requests: SpeechRequest[], setOriginalAvailable: () => void) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(TEMP_PREFIX);
  const originalHttp = tauri.http;
  const originalPresets = configState.presets;
  const originalProfiles = configState.voiceProfiles;
  const requests: SpeechRequest[] = [];
  let originalAvailable = false;
  try {
    configState.presets = [{
      id: "next-voice-repair-test", name: "Voice repair regression",
      channels: { llm: [], vision: [], image: [], tts: [CFG] },
      active: { llm: "", vision: "", image: "", tts: CFG.id },
    }];
    configState.voiceProfiles = [];
    tauri.http = async (request) => {
      const speech = JSON.parse(request.body ?? "{}") as SpeechRequest;
      requests.push(speech);
      if (!originalAvailable && speech.voice === ORIGINAL_VOICE) return missingVoiceResponse();
      return {
        status: 200, contentType: "audio/mpeg",
        bodyBase64: Buffer.from(JSON.stringify({ ...speech, paidRequest: requests.length })).toString("base64"),
      };
    };
    await run(directory.replace(/\\/g, "/"), requests, () => { originalAvailable = true; });
  } finally {
    tauri.http = originalHttp;
    configState.presets = originalPresets;
    configState.voiceProfiles = originalProfiles;
    assert(isAbsolute(directory) && directory.startsWith(TEMP_PREFIX), "cleanup must stay inside the allocated absolute test directory");
    await rm(directory, { recursive: true, force: true });
  }
}

async function filesUnder(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function orphanCleanupPreservesBothPaidFilesOnTrashCollision(): Promise<void> {
  await withProject(async (outputDir, requests) => {
    const projectDir = join(outputDir, ".novel2vn");
    const vocalDir = join(projectDir, "cache", "vocal");
    const trashDir = join(projectDir, "trash");
    const file = "v_ch0_s1_0_1ykzav7_gxb984.mp3";
    const oldPaidAudio = Buffer.from("older paid audio already in trash");
    const newPaidAudio = Buffer.from("newer orphaned paid audio");
    await mkdir(vocalDir, { recursive: true });
    await mkdir(trashDir, { recursive: true });
    await writeFile(join(vocalDir, file), newPaidAudio);
    await writeFile(join(trashDir, file), oldPaidAudio);

    await repairVoiceAssets(CFG, [], [], outputDir, () => {}, 1);

    const bytes = await Promise.all((await filesUnder(projectDir)).map((path) => readFile(path)));
    assert(bytes.some((audio) => audio.equals(oldPaidAudio)),
      "orphan cleanup must not overwrite paid audio already retained under the same trash filename");
    assert(bytes.some((audio) => audio.equals(newPaidAudio)),
      "the newly orphaned paid audio must also remain recoverable after cleanup");
    assert.equal(requests.length, 0, "cleaning an empty script must not synthesize any audio");
  });
}

async function repairingFallbackMappingReusesPaidAudioOrRecoversOriginal(originalRecovered: boolean): Promise<void> {
  await withProject(async (outputDir, requests, setOriginalAvailable) => {
    const cacheRoot = `${outputDir}/.novel2vn/cache`;
    const generated = await generateVoice(CFG, [SCRIPT], [HERO], cacheRoot, () => {}, 1);
    assert.equal(generated.failed.length, 0);
    const key = "ch0_s1_0";
    const fallbackPath = generated.vocal[key];
    assert(fallbackPath, "the initial missing original voice must produce a usable fallback");
    const fallbackBytes = await readFile(fallbackPath);
    assert.equal((JSON.parse(fallbackBytes.toString("utf8")) as SpeechRequest).voice, FALLBACK_VOICE);
    await updateAssetMap(outputDir, (map) => { map.vocal = { ...generated.vocal }; });
    const paidBeforeRepair = requests.length;
    if (originalRecovered) setOriginalAvailable();

    const repaired = await repairVoiceAssets(CFG, [SCRIPT], [HERO], outputDir, () => {}, 1);
    const assets = await readAssetMap(outputDir);
    assert.equal(repaired.failed, 0);
    assert(assets.vocal[key], "repair must leave the dialogue mapped to an existing audio artifact");
    const repairedBytes = await readFile(assets.vocal[key]);
    const actualVoice = (JSON.parse(repairedBytes.toString("utf8")) as SpeechRequest).voice;
    assert.equal(actualVoice, originalRecovered ? ORIGINAL_VOICE : FALLBACK_VOICE);
    // Duplicate paid synthesis is the regression; probing the original voice is allowed on a later repair.
    assert.equal(requests.slice(paidBeforeRepair).filter((request) => request.voice === FALLBACK_VOICE).length, 0,
      "repair must reuse the already-paid fallback instead of synthesizing the identical replacement again");
    if (originalRecovered) {
      assert(requests.slice(paidBeforeRepair).some((request) => request.voice === ORIGINAL_VOICE),
        "repair must be able to generate the originally requested voice once it is available again");
    } else {
      assert.deepEqual(repairedBytes, fallbackBytes, "repair must preserve the previously paid replacement audio bytes");
    }
  });
}

async function main(): Promise<void> {
  const scenarios: [string, () => Promise<void>][] = [
    ["orphan cleanup preserves both paid files on a trash collision", orphanCleanupPreservesBothPaidFilesOnTrashCollision],
    ...([false, true] as const).map((recovered): [string, () => Promise<void>] => [
      recovered ? "repair generates a recovered original voice" : "repair reuses the already-paid fallback",
      () => repairingFallbackMappingReusesPaidAudioOrRecoversOriginal(recovered),
    ]),
  ];
  let failures = 0;
  for (const [name, run] of scenarios) {
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures++;
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.equal(failures, 0, `${failures} voice repair regressions failed`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
