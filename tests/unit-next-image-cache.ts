import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { resetTransparentBackgroundLines, runImageTask } from "../src/core/images";
import type { ApiConfig, ImageTask } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri } from "../src/utils/tauri";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const TRANSPARENT_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/AAAADAgEAmZs7lAAAAABJRU5ErkJggg==";
const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PROJECT_PREFIX = join(process.cwd(), "tests", ".tmp-next-image-cache-");
const IMAGE_CONFIG: ApiConfig = {
  id: "next-image-cache", name: "offline image", baseUrl: "https://image.invalid/v1", apiKey: "test",
  model: "gpt-image-2", adapter: "openai-image", extra: {},
};
const TASK: ImageTask = {
  kind: "background", id: "scene", prompt: "a quiet gate", fileName: "bg_scene.png",
  width: 1, height: 1, usage: "cache regression background",
};

function jsonResponse(payload: unknown, status = 200) {
  return {
    status, contentType: "application/json",
    bodyBase64: Buffer.from(JSON.stringify(payload)).toString("base64"),
  };
}

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const allocated = await mkdtemp(PROJECT_PREFIX);
  const root = allocated.replace(/\\/g, "/");
  const originalHttp = tauri.http;
  const cutout = configState.cutout;
  try {
    resetTransparentBackgroundLines();
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
    await run(root);
  } finally {
    tauri.http = originalHttp;
    configState.cutout = cutout;
    resetTransparentBackgroundLines();
    assert(allocated.startsWith(PROJECT_PREFIX), "cleanup must stay inside the allocated test directory");
    await rm(allocated, { recursive: true, force: true });
  }
}

async function forceFormatChangeReusesNewestImage(): Promise<void> {
  await withProject(async (root) => {
    let requests = 0;
    tauri.http = async () => {
      requests += 1;
      return jsonResponse({ data: [{ b64_json: requests === 1 ? PNG : GIF }] });
    };
    const cache = `${root}/.novel2vn/cache`;
    const original = await runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, { outputDir: root });
    assert(original);
    assert.equal(await tauri.readFileBase64(original), PNG);
    const regenerated = await runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, { outputDir: root, force: true });
    assert(regenerated);
    assert(regenerated.endsWith(".gif"), "the new response must be stored using its actual GIF format");
    assert.equal(await tauri.readFileBase64(regenerated), GIF);
    const beforeReuse = requests;

    const reused = await runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, { outputDir: root });

    assert.equal(reused, regenerated, "cache lookup must reuse the newest GIF rather than the leftover PNG");
    assert.equal(await tauri.readFileBase64(reused), GIF);
    assert.equal(requests, beforeReuse, "reusing the latest paid image must not dispatch another image request");
  });
}

async function failedForceRegenerationPreservesExistingImage(): Promise<void> {
  await withProject(async (root) => {
    let requests = 0;
    tauri.http = async () => {
      requests += 1;
      return requests === 1
        ? jsonResponse({ data: [{ b64_json: PNG }] })
        : jsonResponse({ error: { message: "invalid image generation parameter" } }, 400);
    };
    const cache = `${root}/.novel2vn/cache`;
    const original = await runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, { outputDir: root });
    assert(original);

    await assert.rejects(runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, {
      outputDir: root, force: true, retryCount: 1,
    }));

    assert.equal(await tauri.readFileBase64(original), PNG, "a failed force request must preserve the existing paid artifact");
    const beforeReuse = requests;
    assert.equal(await runImageTask(IMAGE_CONFIG, TASK, cache, () => {}, { outputDir: root }), original);
    assert.equal(requests, beforeReuse, "the preserved artifact must remain reusable after force failure");
  });
}

async function selfCheckFallbackKeepsFinalMetadataAndCache(): Promise<void> {
  await withProject(async (root) => {
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: true };
    let imageRequests = 0;
    let verificationRequests = 0;
    tauri.http = async (request) => {
      if (request.url.includes("/chat/completions")) {
        verificationRequests += 1;
        return jsonResponse({ choices: [{ message: { content: "不符合，轮廓需要修正。" } }] });
      }
      imageRequests += 1;
      return jsonResponse({ data: [{ b64_json: imageRequests === 1 ? TRANSPARENT_PNG : PNG }] });
    };
    const task: ImageTask = {
      ...TASK, kind: "threeview", id: "hero_threeview", fileName: "threeview_hero.png",
      prompt: "character turnaround on a solid chroma key green background",
      transparentPrompt: "character turnaround on a fully transparent background",
    };
    const verifyCfg: ApiConfig = {
      id: "next-image-verify", name: "offline vision", baseUrl: "https://vision.invalid/v1", apiKey: "test",
      model: "vision", extra: {},
    };
    const cache = `${root}/.novel2vn/cache`;
    const finalPath = await runImageTask(IMAGE_CONFIG, task, cache, () => {}, {
      outputDir: root, verifyCfg,
    });
    assert(finalPath);
    assert.equal(verificationRequests, 1, "the fixture must exercise visual rejection and the subsequent regeneration");
    assert.equal(await tauri.readFileBase64(finalPath), PNG, "the final artifact must be the green-screen fallback response");
    const metadata = JSON.parse((await tauri.readTextFile(`${finalPath}.meta.json`)).text) as { transparent?: boolean };
    const beforeReuse = imageRequests;

    const reused = await runImageTask(IMAGE_CONFIG, task, cache, () => {}, { outputDir: root });

    assert.equal(reused, finalPath);
    assert.deepEqual({ transparent: metadata.transparent, additionalImageRequests: imageRequests - beforeReuse }, {
      transparent: false, additionalImageRequests: 0,
    }, "outer self-check regeneration must preserve the inner fallback metadata and reuse its final artifact without paying again");
  });
}

async function main(): Promise<void> {
  const failures: string[] = [];
  for (const test of [forceFormatChangeReusesNewestImage, failedForceRegenerationPreservesExistingImage, selfCheckFallbackKeepsFinalMetadataAndCache]) {
    try {
      await test();
      console.log(`PASS ${test.name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${test.name}: ${message}`);
      console.error(`FAIL ${test.name}: ${message}`);
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
  console.log("=== next image cache regressions passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
