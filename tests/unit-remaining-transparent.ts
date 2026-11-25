import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { resetTransparentBackgroundLines, runImageTask, transparentBackgroundRejected } from "../src/core/images";
import type { ApiConfig, ImageTask } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri, type HttpResult } from "../src/utils/tauri";

const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const BLUE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
const TEMP_PREFIX = resolve("tests", ".tmp-remaining-transparent-");
const CFG: ApiConfig = {
  id: "transparent-recovery", name: "offline image", baseUrl: "https://offline.invalid/v1",
  apiKey: "test", model: "gpt-image-2", adapter: "openai-image", extra: {},
};
const TASK: ImageTask = {
  kind: "item", id: "probe", prompt: "a small blue box on a green background",
  transparentPrompt: "a small blue box with a transparent background", fileName: "item_probe.png",
  width: 1, height: 1, usage: "transparent recovery regression",
};

function response(status: number, payload: unknown): HttpResult {
  return { status, contentType: "application/json", bodyBase64: Buffer.from(JSON.stringify(payload)).toString("base64") };
}

function imageResponse(image: string): HttpResult {
  return response(200, { data: [{ b64_json: image }] });
}

function captureRequests(reply: (body: Record<string, unknown>) => HttpResult): Record<string, unknown>[] {
  const requests: Record<string, unknown>[] = [];
  tauri.http = async (args) => {
    assert(args.body, "these unreferenced item requests must have a JSON body");
    const body = JSON.parse(args.body) as Record<string, unknown>;
    requests.push(body);
    return reply(body);
  };
  return requests;
}

async function withProject(run: (cacheRoot: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(TEMP_PREFIX);
  const originalHttp = tauri.http;
  const originalCutout = configState.cutout;
  resetTransparentBackgroundLines();
  try {
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: true };
    await run(`${directory.replace(/\\/g, "/")}/.novel2vn/cache`);
  } finally {
    tauri.http = originalHttp;
    configState.cutout = originalCutout;
    resetTransparentBackgroundLines();
    assert(isAbsolute(directory) && directory.startsWith(TEMP_PREFIX), "cleanup must stay inside the allocated absolute test directory");
    await rm(directory, { recursive: true, force: true });
  }
}

async function rejectedTransparentParameterFallsBack(parameter: "background" | "output_format"): Promise<void> {
  await withProject(async (cacheRoot) => {
    const requests = captureRequests((body) => body.background === "transparent"
      ? response(400, { error: { message: `Unknown parameter: ${parameter}` } })
      : imageResponse(BLUE_PNG));

    const result = await runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 });
    assert(result, "a rejected optional transparent parameter must still produce the green-screen fallback");
    assert.equal(await tauri.readFileBase64(result), BLUE_PNG);
    assert(transparentBackgroundRejected(CFG), "the rejected capability must be remembered for subsequent image tasks");
    // Replaying a known rejected paid request is the regression, rather than an internal retry implementation detail.
    assert.equal(requests.filter((body) => body.background === "transparent").length, 1,
      "an unsupported transparent request must not be paid for twice");
    assert(requests.slice(1).every((body) => body.background !== "transparent" && body[parameter] === undefined),
      "the fallback must omit the rejected optional parameter");

    const laterRequests = captureRequests(() => imageResponse(BLUE_PNG));
    const later = await runImageTask(CFG, { ...TASK, id: "next", fileName: "item_next.png" }, cacheRoot, () => {}, { retryCount: 1 });
    assert(later);
    assert(laterRequests.length > 0);
    assert(laterRequests.every((body) => body.background !== "transparent" && body[parameter] === undefined),
      "later tasks on the same rejected line must go directly to the supported green-screen mode");
  });
}

async function otherFailuresDoNotDisableTransparent(status: number, message: string): Promise<void> {
  await withProject(async (cacheRoot) => {
    const requests = captureRequests(() => response(status, { error: { message } }));
    await assert.rejects(runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 }));
    assert.equal(transparentBackgroundRejected(CFG), false,
      "authentication and content failures do not establish a missing transparent capability");
    assert(requests.length > 0);
    assert(requests.every((body) => body.background === "transparent"),
      "an unrelated failure must not launch a green-screen downgrade");
  });
}

async function failedFallbackCannotPoisonNextCacheHit(): Promise<void> {
  await withProject(async (cacheRoot) => {
    captureRequests((body) => body.background === "transparent"
      ? imageResponse(RED_PNG)
      : response(400, { error: { message: "invalid image size" } }));
    await assert.rejects(runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 }));
    assert(transparentBackgroundRejected(CFG), "an opaque receipt must reject the transparent capability");

    const requests = captureRequests(() => imageResponse(BLUE_PNG));
    const recovered = await runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 });
    assert(recovered);
    assert(requests.length > 0, "a failed fallback must not let the next run reuse the unvalidated opaque candidate for free");
    assert(requests.every((body) => body.background !== "transparent"));
    assert.equal(await tauri.readFileBase64(recovered), BLUE_PNG,
      "the retry must publish the successful fallback image, not the failed transaction's opaque candidate");
  });
}

async function failedFallbackPreservesPreviousVerifiedArtifact(): Promise<void> {
  await withProject(async (cacheRoot) => {
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
    captureRequests(() => imageResponse(BLUE_PNG));
    const previous = await runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 });
    assert(previous);
    const previousMeta = await readFile(`${previous}.meta.json`, "utf8");
    assert.equal(await tauri.readFileBase64(previous), BLUE_PNG);

    resetTransparentBackgroundLines();
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: true };
    captureRequests((body) => body.background === "transparent"
      ? imageResponse(RED_PNG)
      : response(400, { error: { message: "invalid image size" } }));
    await assert.rejects(runImageTask(CFG, TASK, cacheRoot, () => {}, { force: true, retryCount: 1 }));

    assert.equal(await tauri.readFileBase64(previous), BLUE_PNG,
      "a failed forced replacement must preserve the previously verified paid artifact");
    assert.equal(await readFile(`${previous}.meta.json`, "utf8"), previousMeta,
      "the preserved artifact must retain its matching validation metadata");
  });
}

async function filesUnder(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

async function abortedPaidOpaqueReceiptIsRetainedWithoutReplacingVerifiedArtifact(): Promise<void> {
  await withProject(async (cacheRoot) => {
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
    captureRequests(() => imageResponse(BLUE_PNG));
    const previous = await runImageTask(CFG, TASK, cacheRoot, () => {}, { retryCount: 1 });
    assert(previous);
    const previousMeta = await readFile(`${previous}.meta.json`, "utf8");
    const imagesDirectory = resolve(cacheRoot, "images");
    const publishedFiles = await filesUnder(imagesDirectory);

    let aborted = false;
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: true };
    const requests = captureRequests((body) => {
      assert.equal(body.background, "transparent");
      aborted = true;
      return imageResponse(RED_PNG);
    });
    const result = await runImageTask(CFG, TASK, cacheRoot, () => {}, {
      force: true, retryCount: 1, isAborted: () => aborted,
    });

    assert.equal(requests.length, 1, "an aborted task must not initiate a paid fallback after receiving the in-flight image");
    assert.equal(await tauri.readFileBase64(previous), BLUE_PNG,
      "an unvalidated opaque receipt received after abort must not replace the verified artifact");
    assert.equal(await readFile(`${previous}.meta.json`, "utf8"), previousMeta);
    assert.deepEqual(await filesUnder(imagesDirectory), publishedFiles,
      "an aborted unvalidated receipt must not become a matchable image in the published cache");
    const retainedFiles = (await filesUnder(resolve(cacheRoot)))
      .filter((path) => !path.startsWith(`${imagesDirectory}${sep}`));
    const paidReceipt = Buffer.from(RED_PNG, "base64");
    const retainedBytes = await Promise.all(retainedFiles.map((path) => readFile(path)));
    assert(retainedBytes.some((bytes) => bytes.equals(paidReceipt)),
      "the already-paid opaque receipt must remain recoverable outside the published images directory");
    assert.equal(result, null, "an aborted receipt is retained for recovery rather than returned as a validated artifact");
  });
}

async function main(): Promise<void> {
  const cases: [string, () => Promise<void>][] = [
    ...(["background", "output_format"] as const).map((parameter): [string, () => Promise<void>] =>
      [`unknown ${parameter} falls back once and remembers the line`, () => rejectedTransparentParameterFallsBack(parameter)]),
    ...([
      [401, "Unauthorized"],
      [400, "content policy violation"],
      [400, "invalid image size"],
    ] as const).map(([status, message]): [string, () => Promise<void>] =>
      [`${status} ${message} does not disable transparent`, () => otherFailuresDoNotDisableTransparent(status, message)]),
    ["failed fallback cannot poison the next cache hit", failedFallbackCannotPoisonNextCacheHit],
    ["failed fallback preserves a verified prior artifact", failedFallbackPreservesPreviousVerifiedArtifact],
    ["aborted paid opaque receipt is retained without replacing the verified artifact", abortedPaidOpaqueReceiptIsRetainedWithoutReplacingVerifiedArtifact],
  ];
  let failures = 0;
  for (const [name, run] of cases) {
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures++;
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  assert.equal(failures, 0, `${failures} transparent recovery regressions failed`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
