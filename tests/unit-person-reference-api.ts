import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateImage, ReferenceImageError } from "../src/api/openaiCompatible";
import { buildImageTasks, runImageTask } from "../src/core/images";
import type { ApiConfig, CharacterCard, ImageTask } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri, type HttpResult } from "../src/utils/tauri";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8Z8AAAAASUVORK5CYII=";
type ImageRequest = Parameters<typeof tauri.http>[0];

function imageConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    id: "person-reference-api",
    name: "Person reference API regression",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "offline-test-key",
    model: "gpt-image-2",
    adapter: "openai-image",
    extra: {},
    ...overrides,
  };
}

function jsonResponse(payload: unknown): HttpResult {
  return {
    status: 200,
    contentType: "application/json",
    bodyBase64: Buffer.from(JSON.stringify(payload)).toString("base64"),
  };
}

async function captureImageRequests(
  scenario: () => Promise<void>,
  response: HttpResult = jsonResponse({ data: [{ b64_json: PNG_B64 }] }),
): Promise<ImageRequest[]> {
  const originalHttp = tauri.http;
  const requests: ImageRequest[] = [];
  tauri.http = async (request) => {
    requests.push(request);
    return response;
  };
  try {
    await scenario();
    return requests;
  } finally {
    tauri.http = originalHttp;
  }
}

async function testMinimaxSendsCharacterSubjectReference(): Promise<void> {
  const cfg = imageConfig({
    baseUrl: "https://api.minimaxi.com",
    model: "image-01",
    adapter: "minimax-image",
  });
  const requests = await captureImageRequests(async () => {
    const generated = await generateImage(cfg, "the referenced person wearing a winter coat", {
      references: [
        { role: "style", dataB64: "c3R5bGU=", mime: "image/png", required: false },
        { role: "identity", dataB64: PNG_B64, mime: "image/png", required: true },
      ],
    });
    assert.equal(generated.dataB64, PNG_B64);
  }, jsonResponse({ data: { image_base64: [PNG_B64] } }));
  const body = JSON.parse(requests[0].body ?? "{}") as Record<string, unknown>;
  assert.deepEqual(body.subject_reference, [{ type: "character", image_file: `data:image/png;base64,${PNG_B64}` }]);
  assert(!("image" in body) && !("image2" in body) && !("image3" in body), "MiniMax must use its native subject-reference schema");
}

async function testOfficialCharacterReferenceUsesMultipartEdits(): Promise<void> {
  for (const model of ["gpt-image-2", "openai/gpt-image-2"]) {
    const requests = await captureImageRequests(async () => {
      const generated = await generateImage(imageConfig({ model, baseUrl: "https://api.openai.com/v1" }), "same character, standing", {
        references: [{ role: "identity", dataB64: PNG_B64, mime: "image/png", required: true }],
      });
      assert.equal(generated.dataB64, PNG_B64);
    });
    assert.equal(requests[0].url, "https://api.openai.com/v1/images/edits");
    assert.match(requests[0].headers?.["Content-Type"] ?? "", /^multipart\/form-data; boundary=/);
    const multipart = Buffer.from(requests[0].bodyBase64 ?? "", "base64");
    assert(multipart.includes(Buffer.from(PNG_B64, "base64")), "the character image bytes must reach the edits endpoint");
  }
}

async function testMinimaxReferenceRejectionRemainsTyped(): Promise<void> {
  const image = Buffer.concat([Buffer.from(PNG_B64, "base64"), Buffer.alloc(2048)]).toString("base64");
  const response = { ...jsonResponse({ error: { message: "No image inputs or edits on this route" } }), status: 413 };
  const requests = await captureImageRequests(async () => {
    await assert.rejects(generateImage(imageConfig({ model: "image-01", adapter: "minimax-image" }), "same person", {
      references: [{ role: "identity", dataB64: image, mime: "image/png", required: true }],
    }), (error: unknown) => error instanceof ReferenceImageError && error.code === "REFERENCE_UNSUPPORTED");
  }, response);
  assert.equal(requests.length, 1, "rejected character references must not be replayed as a different paid request");
}

async function testRelayReferenceKeepsCompatibleGenerationsRequest(): Promise<void> {
  const requests = await captureImageRequests(async () => {
    const generated = await generateImage(imageConfig(), "same character", {
      references: [{ role: "identity", dataB64: PNG_B64, mime: "image/png", required: true }],
    });
    assert.equal(generated.dataB64, PNG_B64);
  });
  assert.equal(requests[0].url, "https://relay.example.com/v1/images/generations");
  assert.equal(JSON.parse(requests[0].body ?? "{}").image, PNG_B64);
}

async function testRawCharacterPhotosRetainTheirMimeInQwenRequests(): Promise<void> {
  // The regression concerns signature-to-MIME routing; decoding belongs to the external image service.
  const photos = [
    { mime: "image/jpeg", base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString("base64") },
    { mime: "image/webp", base64: Buffer.from("RIFF\x16\0\0\0WEBPVP8 ", "binary").toString("base64") },
  ];
  for (const photo of photos) {
    const alice: CharacterCard = {
      id: "alice", name: "Alice", appearance: "silver hair", clothing: "coat", personality: "",
      voiceDesc: "", imagePrompt: "silver-haired character", color: "#fff", referenceImage: photo.base64,
    };
    const baseline = buildImageTasks([], { title: "test", characters: [alice], scenes: [], items: [] }, { styleAnchor: false })
      .find((task) => task.kind === "threeview");
    assert(baseline, "an uploaded character photo must create a baseline task");
    const requests = await captureImageRequests(async () => {
      const generated = await generateImage(imageConfig({
        baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen-Image-Edit-2509", adapter: "siliconflow-image",
      }), baseline.prompt, { references: baseline.references });
      assert.equal(generated.dataB64, PNG_B64);
    });
    assert.equal(JSON.parse(requests[0].body ?? "{}").image, `data:${photo.mime};base64,${photo.base64}`);
  }
}

async function testExpressionEditsForwardUserAndSelfcheckCorrections(): Promise<void> {
  const directory = (await mkdtemp(join(tmpdir(), "novelforge-person-reference-api-"))).replace(/\\/g, "/");
  const originalCutout = configState.cutout;
  const corrections = [
    { source: "user", text: "keep the violet eyes and the red hairpin" },
    { source: "selfcheck", text: "restore the silver bangs" },
  ];
  const alice: CharacterCard = {
    id: "alice", name: "Alice", appearance: "silver hair", clothing: "coat", personality: "",
    voiceDesc: "", imagePrompt: "silver-haired character", color: "#fff", emotions: ["happy"],
  };
  try {
    configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
    const basePath = `${directory}/base.png`;
    await tauri.writeFileBase64(basePath, PNG_B64);
    for (const correction of corrections) {
      const happy = buildImageTasks([], { title: "test", characters: [alice], scenes: [], items: [] }, {
        styleAnchor: false, feedback: correction.source === "user" ? correction.text : undefined,
      }).find((task) => task.kind === "figure" && task.id === "alice_happy");
      assert(happy, "the requested expression must have an image task");
      const task: ImageTask = {
        ...happy,
        prompt: correction.source === "selfcheck" ? `${happy.prompt}, IMPORTANT FIX: ${correction.text}` : happy.prompt,
      };
      const requests = await captureImageRequests(async () => {
        const generatedPath = await runImageTask(imageConfig(), task, `${directory}/.novel2vn/cache`, () => {}, {
          outputDir: directory, figureBase: { alice: basePath }, force: true,
        });
        assert(generatedPath, "expression edits must produce a usable asset");
        assert.equal(await tauri.readFileBase64(generatedPath), PNG_B64);
      });
      assert.equal(requests[0].url, "https://relay.example.com/v1/images/edits");
      const multipart = Buffer.from(requests[0].bodyBase64 ?? "", "base64").toString("utf8");
      const prompt = /name="prompt"\r\n\r\n([\s\S]*?)\r\n--/.exec(multipart)?.[1];
      assert(prompt?.includes(correction.text), `expression edits dropped the requested correction: ${correction.text}`);
    }
  } finally {
    configState.cutout = originalCutout;
    await rm(directory, { recursive: true, force: true });
  }
}

const scenarios = [
  testMinimaxSendsCharacterSubjectReference,
  testMinimaxReferenceRejectionRemainsTyped,
  testOfficialCharacterReferenceUsesMultipartEdits,
  testRelayReferenceKeepsCompatibleGenerationsRequest,
  testRawCharacterPhotosRetainTheirMimeInQwenRequests,
  testExpressionEditsForwardUserAndSelfcheckCorrections,
];

async function main(): Promise<void> {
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
  assert.equal(failures.length, 0, `person-reference API regressions: ${failures.join(", ")}`);
  console.log("=== person-reference API regression tests passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
