import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { ReferenceImageError } from "../src/api/providers";
import { runImageTask } from "../src/core/images";
import { regenerateImages } from "../src/core/regenerate";
import type { ApiConfig, ChapterScript, ExtractionResult, ImageTask } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri, type HttpResult } from "../src/utils/tauri";

type ImageRequest = Parameters<typeof tauri.http>[0];
type SceneEdit = "shot" | "scene";

function pngChunk(type: string, payload: Buffer): Buffer {
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

function pixelPng(red: number, green: number, blue: number): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, red, green, blue, 255]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const PRIMARY_PNG = pixelPng(255, 0, 0);
const SECONDARY_PNG = pixelPng(0, 0, 255);

function imageConfig(maxReferences = 3, supportsEditing = true): ApiConfig {
  return {
    id: "next-image-api", name: "Image result and reference limits", baseUrl: "https://relay.example.com/v1",
    apiKey: "offline-test-key", model: "gpt-image-2", adapter: "openai-image",
    extra: {
      imageCapabilitiesModel: "gpt-image-2",
      imageCapabilities: {
        maxReferenceImages: maxReferences, supportsImageEdit: supportsEditing,
        supportsSeed: false, referenceEncoding: "raw-base64",
      },
    },
  };
}

function jsonResponse(payload: unknown, status = 200): HttpResult {
  return { status, contentType: "application/json", bodyBase64: Buffer.from(JSON.stringify(payload)).toString("base64") };
}

async function withImageRuntime(
  output: string,
  scenario: (outputDir: string, requests: ImageRequest[]) => Promise<void>,
): Promise<void> {
  const directory = (await mkdtemp(join(tmpdir(), "novelforge-next-image-api-"))).replace(/\\/g, "/");
  const originalHttp = tauri.http;
  const originalCutout = configState.cutout;
  const requests: ImageRequest[] = [];
  configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
  tauri.http = async (request) => {
    requests.push(request);
    return request.url.endsWith("/images/edits")
      ? jsonResponse({ data: [{ b64_json: output }] })
      : jsonResponse({ error: { message: "invalid image generation parameters" } }, 400);
  };
  try {
    await tauri.writeFileBase64(`${directory}/primary.png`, PRIMARY_PNG);
    await tauri.writeFileBase64(`${directory}/secondary.png`, SECONDARY_PNG);
    await scenario(directory, requests);
  } finally {
    tauri.http = originalHttp;
    configState.cutout = originalCutout;
    await rm(directory, { recursive: true, force: true });
  }
}

function expressionTask(): ImageTask {
  return {
    kind: "figure", id: "hero_happy", characterId: "hero", emotion: "happy", editVariant: "expression",
    refFromTask: "hero", prompt: "the same character with a happy expression", fileName: "figure_hero_happy.png",
    width: 1024, height: 1024,
  };
}

function sceneTask(variant: SceneEdit): ImageTask {
  return {
    kind: variant === "shot" ? "shot" : "cg", id: `two_people_${variant}`, characterId: "hero", editVariant: variant,
    refFromTask: "hero_threeview", refFromTasks: ["guest_threeview"], prompt: "the two characters standing in a library",
    fileName: `two_people_${variant}.png`, width: 1536, height: 1024,
  };
}

async function testMalformedEditResultIsNotPublished(output: string): Promise<void> {
  await withImageRuntime(output, async (outputDir) => {
    const task = expressionTask();
    const cacheRoot = `${outputDir}/.novel2vn/cache`;
    await assert.rejects(runImageTask(imageConfig(), task, cacheRoot, () => {}, {
      outputDir, figureBase: { hero: `${outputDir}/primary.png` }, force: true, retryCount: 1,
    }), "invalid edited image data must not be returned as a generated asset");
    assert.equal(await tauri.pathExists(`${cacheRoot}/images/${task.fileName}`), false,
      "a rejected edit result must not be published into the image cache");
    assert.equal(await tauri.pathExists(`${cacheRoot}/images/${task.fileName}.meta.json`), false);
    assert.equal(await tauri.readFileBase64(`${outputDir}/primary.png`), PRIMARY_PNG);
  });
}

async function testValidPngEditRemainsUsable(): Promise<void> {
  await withImageRuntime(SECONDARY_PNG, async (outputDir) => {
    const generated = await runImageTask(imageConfig(), expressionTask(), `${outputDir}/.novel2vn/cache`, () => {}, {
      outputDir, figureBase: { hero: `${outputDir}/primary.png` }, force: true,
    });
    assert(generated, "a valid edited PNG must remain available to the caller");
    assert.equal(await tauri.readFileBase64(generated), SECONDARY_PNG);
    assert.equal(await tauri.readFileBase64(`${outputDir}/primary.png`), PRIMARY_PNG);
  });
}

async function testSceneEditsRespectOneReferenceLimit(variant: SceneEdit): Promise<void> {
  await withImageRuntime(SECONDARY_PNG, async (outputDir, requests) => {
    const generated = await runImageTask(imageConfig(1), sceneTask(variant), `${outputDir}/.novel2vn/cache`, () => {}, {
      outputDir, force: true,
      figureBase: { hero_threeview: `${outputDir}/primary.png`, guest_threeview: `${outputDir}/secondary.png` },
    });
    assert(generated, "the required primary identity must remain usable within the one-reference limit");
    assert.equal(await tauri.readFileBase64(generated), SECONDARY_PNG);
    const edit = requests.find((request) => request.url.endsWith("/images/edits"));
    assert(edit, "the scene must use the supported edit endpoint");
    const multipart = Buffer.from(edit.bodyBase64 ?? "", "base64");
    assert.equal([...multipart.toString("latin1").matchAll(/Content-Disposition: form-data; name="image(?:\[\])?"; filename=/g)].length, 1,
      "the multipart body must not exceed the configured reference limit");
    assert(multipart.includes(Buffer.from(PRIMARY_PNG, "base64")), "the required primary identity must be retained");
    assert(!multipart.includes(Buffer.from(SECONDARY_PNG, "base64")), "the optional secondary identity must be omitted at limit one");
  });
}

async function testDisabledSceneReferencesFailBeforeDispatch(variant: SceneEdit, supportsEditing: boolean): Promise<void> {
  await withImageRuntime(SECONDARY_PNG, async (outputDir, requests) => {
    const task = sceneTask(variant);
    const cacheRoot = `${outputDir}/.novel2vn/cache`;
    await assert.rejects(runImageTask(imageConfig(0, supportsEditing), task, cacheRoot, () => {}, {
      outputDir, force: true,
      figureBase: { hero_threeview: `${outputDir}/primary.png`, guest_threeview: `${outputDir}/secondary.png` },
    }), (error: unknown) => error instanceof ReferenceImageError && error.code === "REFERENCE_UNSUPPORTED");
    assert.equal(requests.length, 0, "required identity references disabled by the channel must not trigger a paid request");
    assert.equal(await tauri.pathExists(`${cacheRoot}/images/${task.fileName}`), false);
  });
}

async function testSingleCgRegenerationKeepsEveryCharacterReference(): Promise<void> {
  await withImageRuntime(SECONDARY_PNG, async (outputDir, requests) => {
    const cacheDir = `${outputDir}/.novel2vn/cache/images`;
    await tauri.writeFileBase64(`${cacheDir}/threeview_hero.png`, PRIMARY_PNG);
    await tauri.writeFileBase64(`${cacheDir}/threeview_guest.png`, SECONDARY_PNG);
    const cards: ExtractionResult = {
      title: "Two characters", scenes: [], items: [],
      characters: ["hero", "guest"].map((id) => ({
        id, name: id, appearance: `${id} has a distinct face`, clothing: "coat", personality: "", voiceDesc: "",
        imagePrompt: `${id} wearing a coat`, color: "#fff",
      })),
    };
    const chapters: ChapterScript[] = [{
      chapter: 0, title: "Library meeting", scenes: [{
        id: "library", location: "library", atmosphere: "quiet", time: "day", bgPrompt: "library interior",
        figures: ["hero", "guest"], itemEvents: [], lines: [{ type: "narration", text: "They greeted each other." }],
        cgEvent: { triggerIndex: 0, title: "Greeting", description: "Hero greets the guest", imagePrompt: "hero and guest greeting in a library" },
      }],
    }];
    const generated = await regenerateImages({
      cfg: imageConfig(3), chapters, cards, materials: [], outputDir, log: () => {},
      styleAnchor: false, threeView: true, figureEmotions: false, actions: false,
    }, (task) => task.kind === "cg");
    assert.equal(generated.length, 1, "single-CG regeneration must produce its selected image");
    assert.equal(await tauri.readFileBase64(generated[0].path), SECONDARY_PNG);
    const edit = requests.find((request) => request.url.endsWith("/images/edits"));
    assert(edit, "character references must reach the scene editing endpoint");
    const multipart = Buffer.from(edit.bodyBase64 ?? "", "base64");
    assert.equal([...multipart.toString("latin1").matchAll(/Content-Disposition: form-data; name="image(?:\[\])?"; filename=/g)].length, 2,
      "single-CG regeneration must preload both the primary and additional character dependencies");
    assert(multipart.includes(Buffer.from(PRIMARY_PNG, "base64")), "the primary character reference must be sent");
    assert(multipart.includes(Buffer.from(SECONDARY_PNG, "base64")), "the second character reference must be sent");
  });
}

async function main(): Promise<void> {
  const scenarios: Array<{ name: string; run: () => Promise<void> }> = [
    { name: "base64 text is not published as an edited PNG", run: () => testMalformedEditResultIsNotPublished(Buffer.from("The image could not be generated.").toString("base64")) },
    { name: "invalid base64 is not published as an edited PNG", run: () => testMalformedEditResultIsNotPublished("not-base64!!!") },
    { name: "valid PNG edit remains usable", run: testValidPngEditRemainsUsable },
    { name: "single-CG regeneration retains both character references", run: testSingleCgRegenerationKeepsEveryCharacterReference },
  ];
  for (const variant of ["shot", "scene"] as const) {
    scenarios.push({ name: `${variant} edit respects limit one`, run: () => testSceneEditsRespectOneReferenceLimit(variant) });
    for (const supportsEditing of [true, false]) {
      scenarios.push({
        name: `${variant} with zero references and editing=${supportsEditing} rejects required identity`,
        run: () => testDisabledSceneReferencesFailBeforeDispatch(variant, supportsEditing),
      });
    }
  }
  const failures: string[] = [];
  for (const scenario of scenarios) {
    try {
      await scenario.run();
      console.log(`PASS ${scenario.name}`);
    } catch (error) {
      failures.push(scenario.name);
      console.error(`FAIL ${scenario.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.equal(failures.length, 0, `next image API regressions: ${failures.join(", ")}`);
  console.log("=== next image API regression tests passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
