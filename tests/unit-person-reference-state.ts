import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { saveEditedCards } from "../src/core/cards";
import { buildImageTasks, resolveImageTaskReferences, runImageTask } from "../src/core/images";
import { regenerateImages } from "../src/core/regenerate";
import {
  computeProjectVisualBibleFingerprint,
  loadVisualBible,
  visualBibleManifestPath,
  visualBiblePath,
} from "../src/core/visualBible";
import type { ApiConfig, CharacterCard, ExtractionResult, ImageTask, NovelDoc, ProjectVisualBible } from "../src/core/types";
import { configState } from "../src/stores/config";
import { tauri } from "../src/utils/tauri";

// Same-size PNGs with different decoded pixels, rather than differing base64 whitespace.
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const BLUE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
const PROJECT_PREFIX = join(process.cwd(), "tests", ".tmp-person-reference-state-");

function character(id: string): CharacterCard {
  return {
    id, name: id, appearance: "silver hair", clothing: "black coat", personality: "calm",
    voiceDesc: "soft", imagePrompt: "silver hair, black coat", threeViewPrompt: "silver hair turnaround",
    color: "#fff", referenceImagePath: `character-reference_${id}.png`,
  };
}

function approvedBible(): ProjectVisualBible {
  return {
    version: 1, status: "approved", styleSource: "novel_analysis", styleDescription: "anime",
    styleReferencePath: "style-sample.png", inputFingerprint: "initial",
    characters: {
      alice: {
        sourceReferencePath: "character-reference_alice.png", threeViewPath: "threeview_alice.png",
        prompt: "silver hair turnaround", approved: true, revision: 1,
        sourceRevision: 1, sheetSourceRevision: 1,
      },
      bob: {
        sourceReferencePath: "character-reference_bob.png", threeViewPath: "threeview_bob.png",
        prompt: "silver hair turnaround", approved: true, revision: 1,
        sourceRevision: 1, sheetSourceRevision: 1,
      },
    },
  };
}

const NOVEL: NovelDoc = {
  fileName: "novel.txt", sourcePath: "", encoding: "UTF-8", fullText: "A character arrives.",
  chapters: [{ index: 0, title: "Arrival", text: "A character arrives.", charCount: 20 }],
};

async function withProject(run: (root: string, bible: ProjectVisualBible) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(PROJECT_PREFIX);
  const root = directory.replace(/\\/g, "/");
  try {
    const bible = approvedBible();
    await tauri.writeFileBase64(visualBiblePath(root, bible.styleReferencePath), RED_PNG);
    for (const entry of Object.values(bible.characters)) {
      assert(entry.sourceReferencePath);
      await tauri.writeFileBase64(visualBiblePath(root, entry.sourceReferencePath), RED_PNG);
      await tauri.writeFileBase64(visualBiblePath(root, entry.threeViewPath), RED_PNG);
    }
    await tauri.writeTextFile(visualBibleManifestPath(root), JSON.stringify(bible));
    await run(root, bible);
  } finally {
    assert(directory.startsWith(PROJECT_PREFIX), "cleanup must stay inside the allocated test directory");
    await rm(directory, { recursive: true, force: true });
  }
}

async function replacingUploadedReferenceChangesFingerprint(): Promise<void> {
  await withProject(async (root, bible) => {
    const original = character("alice");
    const before = await computeProjectVisualBibleFingerprint(root, bible, NOVEL, [original]);
    const replacement = { ...original, referenceImage: BLUE_PNG };
    const after = await computeProjectVisualBibleFingerprint(root, bible, NOVEL, [replacement]);
    assert.notEqual(after, before, "a newly uploaded person must invalidate the old approved identity fingerprint");
  });
}

async function savingReferenceChangeUpdatesManifest(action: "replace" | "clear"): Promise<void> {
  await withProject(async (root) => {
    const cards = { title: "novel", characters: [character("alice"), character("bob")], scenes: [], items: [] };
    await tauri.writeTextFile(`${root}/.novel2vn/cards.json`, JSON.stringify(cards));
    const aliceImage = `${root}/.novel2vn/cache/images/figure_alice_normal.png`;
    const bobImage = `${root}/.novel2vn/cache/images/figure_bob_normal.png`;
    await tauri.writeFileBase64(aliceImage, RED_PNG);
    await tauri.writeFileBase64(bobImage, RED_PNG);
    const originalSource = cards.characters[0].referenceImagePath;
    assert(originalSource);
    const editedAlice = action === "replace"
      ? { ...cards.characters[0], referenceImage: BLUE_PNG }
      : { ...cards.characters[0], referenceImage: undefined, referenceImagePath: undefined };
    const edited = { ...cards, characters: [editedAlice, cards.characters[1]] };

    await saveEditedCards(root, edited, () => {});

    const loaded = await loadVisualBible(root);
    assert(loaded.visualBible, loaded.warnings.join("\n"));
    const updatedAlice = loaded.visualBible.characters.alice;
    assert(updatedAlice);
    assert.equal(updatedAlice.approved, false, "a replaced or cleared identity must be reviewed before generating images");
    assert.notEqual(loaded.visualBible.status, "approved", "a changed identity must make the visual bible pending review");
    const persisted = JSON.parse((await tauri.readTextFile(`${root}/.novel2vn/cards.json`)).text) as ExtractionResult;
    const storedAlice = persisted.characters.find((card) => card.id === "alice");
    assert(storedAlice);
    assert.equal(storedAlice.referenceImage, undefined, "published cards must not retain inline uploaded image bytes");
    assert.notEqual(storedAlice.referenceImagePath, originalSource, "cards must not retain the previous identity source path");
    if (action === "replace") {
      assert(updatedAlice.sourceReferencePath, "the replacement must be published as a source artifact");
      assert.notEqual(updatedAlice.sourceReferencePath, originalSource, "a replacement must not overwrite the old source artifact");
      assert.equal(await tauri.readFileBase64(visualBiblePath(root, updatedAlice.sourceReferencePath)), BLUE_PNG,
        "the published identity source must contain the newly uploaded person's image");
    } else {
      assert.equal(updatedAlice.sourceReferencePath, undefined, "clearing the card's reference must also clear the visual bible source");
      assert.equal(storedAlice.referenceImagePath, undefined, "cleared cards must not point at an identity source");
    }
    assert.equal(await tauri.readFileBase64(visualBiblePath(root, originalSource)), RED_PNG,
      "previous identity artifacts must remain available for recovery");
    assert.equal(await tauri.pathExists(aliceImage), false, "changing a person's reference must invalidate their old generated portrait");
    assert.equal(await tauri.readFileBase64(bobImage), RED_PNG, "an unchanged character's paid image must remain reusable");
  });
}

async function costumeImageUsesItsApprovedCostumeSheet(): Promise<void> {
  await withProject(async (root, bible) => {
    const card = { ...character("alice"), costumes: [{ id: "winter", name: "Winter", prompt: "white winter coat" }] };
    const costumePath = visualBiblePath(root, "threeview_alice_ct_winter.png");
    await tauri.writeFileBase64(costumePath, BLUE_PNG);
    bible.characters.alice.costumeSheets = {
      winter: { threeViewPath: "threeview_alice_ct_winter.png", prompt: "white winter coat", approved: true, revision: 1 },
    };
    const tasks = buildImageTasks([], { title: "novel", characters: [card], scenes: [], items: [] }, {
      detail: "full", styleAnchor: false,
    });
    const task = tasks.find((candidate) => candidate.costume === "winter");
    assert(task, "the costume must have a production image task");
    const references = await resolveImageTaskReferences(task, {
      outputDir: root, visualBible: bible,
      figureBase: { alice_threeview: visualBiblePath(root, "threeview_alice.png") },
    });
    assert.equal(references.find((reference) => reference.role === "identity")?.dataB64, BLUE_PNG,
      "the costume-specific approved identity must win over the default outfit in figureBase");
  });
}

async function changingBasePortraitInvalidatesExpressionCache(): Promise<void> {
  await withProject(async (root) => {
    const basePath = `${root}/base.png`;
    await tauri.writeFileBase64(basePath, RED_PNG);
    const cfg: ApiConfig = {
      id: "person-state", name: "offline image", baseUrl: "https://offline.invalid/v1", apiKey: "test",
      model: "gpt-image-2", adapter: "openai-image", extra: {},
    };
    const task: ImageTask = {
      kind: "figure", id: "alice_happy", characterId: "alice", emotion: "happy", editVariant: "expression",
      refFromTask: "alice", prompt: "a happy silver-haired person", fileName: "figure_alice_happy.png",
      width: 1, height: 1,
    };
    const options = { outputDir: root, figureBase: { alice: basePath } };
    const originalHttp = tauri.http;
    const cutout = configState.cutout;
    const respondWith = (image: string): typeof tauri.http => async () => ({
      status: 200, contentType: "application/json",
      bodyBase64: Buffer.from(JSON.stringify({ data: [{ b64_json: image }] })).toString("base64"),
    });
    try {
      configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
      tauri.http = respondWith(RED_PNG);
      const first = await runImageTask(cfg, task, `${root}/.novel2vn/cache`, () => {}, options);
      assert(first);
      assert.equal(await tauri.readFileBase64(first), RED_PNG);

      tauri.http = async () => { throw new Error("unchanged references must reuse the paid expression"); };
      assert.equal(await runImageTask(cfg, task, `${root}/.novel2vn/cache`, () => {}, options), first);

      await tauri.writeFileBase64(basePath, BLUE_PNG);
      tauri.http = respondWith(BLUE_PNG);
      const refreshed = await runImageTask(cfg, task, `${root}/.novel2vn/cache`, () => {}, options);
      assert(refreshed);
      assert.equal(await tauri.readFileBase64(refreshed), BLUE_PNG,
        "a changed base portrait must not return an expression derived from the previous person");
    } finally {
      tauri.http = originalHttp;
      configState.cutout = cutout;
    }
  });
}

async function regeneratingBaseInvalidatesLegacyExpressions(): Promise<void> {
  await withProject(async (root) => {
    const cacheRoot = `${root}/.novel2vn/cache`;
    const basePath = `${cacheRoot}/images/figure_alice_normal.png`;
    const expressionPath = `${cacheRoot}/images/figure_alice_happy.png`;
    await tauri.writeFileBase64(basePath, RED_PNG);
    await tauri.writeFileBase64(expressionPath, RED_PNG);
    const cfg: ApiConfig = {
      id: "legacy-person", name: "offline", baseUrl: "https://offline.invalid/v1", apiKey: "test",
      model: "gpt-image-2", adapter: "openai-image", extra: {},
    };
    const cards = { title: "novel", characters: [character("alice")], scenes: [], items: [] };
    const originalHttp = tauri.http;
    const cutout = configState.cutout;
    try {
      configState.cutout = { mode: "off", modelId: "isnet-anime", transparentBackground: false };
      tauri.http = async () => ({ status: 200, contentType: "application/json",
        bodyBase64: Buffer.from(JSON.stringify({ data: [{ b64_json: BLUE_PNG }] })).toString("base64") });
      await regenerateImages({ cfg, chapters: [], cards, materials: [], outputDir: root, log: () => {},
        threeView: false, actions: false, styleAnchor: false }, (task) => task.kind === "figure" && task.id === "alice");
      assert.equal(await tauri.readFileBase64(basePath), BLUE_PNG);
      assert.equal(await tauri.readFileBase64(expressionPath), RED_PNG, "old paid expressions remain recoverable until regenerated");
      const expression = buildImageTasks([], cards, { threeView: false, actions: false, styleAnchor: false })
        .find((task) => task.id === "alice_happy");
      assert(expression);
      const refreshed = await runImageTask(cfg, { ...expression, width: 1, height: 1 }, cacheRoot, () => {}, { outputDir: root });
      assert(refreshed);
      assert.equal(await tauri.readFileBase64(refreshed), BLUE_PNG, "legacy expression caches must follow a regenerated base portrait");
    } finally {
      tauri.http = originalHttp;
      configState.cutout = cutout;
    }
  });
}

async function main(): Promise<void> {
  const failures: string[] = [];
  const cases: Array<[string, () => Promise<void>]> = [
    ["replacingUploadedReferenceChangesFingerprint", replacingUploadedReferenceChangesFingerprint],
    ["savingNewPersonPublishesSourceAndInvalidatesOnlyTheirImages", () => savingReferenceChangeUpdatesManifest("replace")],
    ["clearingPersonReferenceUpdatesManifestAndInvalidatesOnlyTheirImages", () => savingReferenceChangeUpdatesManifest("clear")],
    ["costumeImageUsesItsApprovedCostumeSheet", costumeImageUsesItsApprovedCostumeSheet],
    ["changingBasePortraitInvalidatesExpressionCache", changingBasePortraitInvalidatesExpressionCache],
    ["regeneratingBaseInvalidatesLegacyExpressions", regeneratingBaseInvalidatesLegacyExpressions],
  ];
  for (const [name, test] of cases) {
    try {
      await test();
      console.log(`PASS ${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${name}: ${message}`);
      console.error(`FAIL ${name}: ${message}`);
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
  console.log("=== person reference state regression tests passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
