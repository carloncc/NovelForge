import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { assembleProject } from "../src/core/project";
import { SUPPORTED_WEBGAL_VERSION } from "../src/core/render";
import { demoScriptAll } from "../src/core/script";
import type { ChapterScript, ExtractionResult } from "../src/core/types";
import { tauri } from "../src/utils/tauri";

const PROJECT_PREFIX = join(process.cwd(), "tests", ".tmp-remaining-data-");
const CARDS: ExtractionResult = { title: "书名", characters: [], scenes: [], items: [] };
const REFERENCED_AUDIO = "v_ch0_s1_0_1ykzav7_gxb984.mp3";
const ORPHAN_AUDIO = "v_ch9_s9_0_1ykzav7_gxb984.mp3";
const CHAPTER: ChapterScript = {
  chapter: 0, title: "第一章 初见", scenes: [{
    id: "s1", location: "城门", atmosphere: "宁静", time: "清晨", bgPrompt: "a gate",
    itemEvents: [], figures: [], lines: [{ type: "narration", text: "她推开门，走进春天。" }],
  }],
};

function demoPreservesBody(text: string, body: string, heading?: string): void {
  const scripts = demoScriptAll([{ index: 0, title: CHAPTER.title, text, charCount: text.length }], CARDS);
  const spoken = scripts.flatMap((chapter) => chapter.scenes.flatMap((scene) => scene.lines.map((line) => line.text)));
  assert(spoken.join("\n").includes(body), "heading removal must preserve the body that follows a single newline");
  if (heading) assert(!spoken.some((line) => line.includes(heading)), "a title must not become part of a spoken narration line");
}

async function withAssemblyProject(run: (root: string) => Promise<void>): Promise<void> {
  const allocated = await mkdtemp(PROJECT_PREFIX);
  const root = allocated.replace(/\\/g, "/");
  try {
    const template = `${root}/template`;
    await tauri.writeTextFile(`${template}/index.html`, "<!doctype html><html><head><title>Fixture</title></head><body></body></html>");
    await tauri.writeTextFile(`${template}/webgal-engine.json`, JSON.stringify({ version: SUPPORTED_WEBGAL_VERSION }));
    await tauri.writeTextFile(`${template}/game/userStyleSheet.css`, "/* test template */");
    await run(root);
  } finally {
    assert(allocated.startsWith(PROJECT_PREFIX), "cleanup must stay inside the allocated test directory");
    await rm(allocated, { recursive: true, force: true });
  }
}

async function assemble(root: string, vocal: Record<string, string> = {}): Promise<void> {
  await assembleProject({
    outputDir: `${root}/output`, templateDir: `${root}/template`, title: CARDS.title, gameKey: "data-regression",
    chapters: [CHAPTER], cards: CARDS, assets: { bg: {}, cg: {}, figure: {}, item: {}, vocal },
    titleCoverMode: "none", titleLogoMode: "none", themeFromArtwork: false, useBgm: false, useSe: false,
    log: () => {},
  });
}

async function customAudioStaysInExportAndExistingTrashIsPreserved(): Promise<void> {
  await withAssemblyProject(async (root) => {
    const vocalDir = `${root}/output/game/vocal`;
    const trashDir = `${root}/output/.novel2vn/trash/vocal`;
    const customFiles = [
      { name: "custom_voice.wav", content: "current custom WAV" },
      { name: "custom.ogg", content: "current custom OGG" },
      { name: "v_custom_recording.wav", content: "user recording with a v_ prefix" },
    ];
    for (const file of customFiles) await tauri.writeTextFile(`${vocalDir}/${file.name}`, file.content);
    await tauri.writeTextFile(`${trashDir}/custom_voice.wav`, "previous archived custom WAV");

    await assemble(root);

    for (const file of customFiles) {
      assert.equal(await tauri.pathExists(`${vocalDir}/${file.name}`), true, `assembling must keep user-supplied audio: ${file.name}`);
      assert.equal(await tauri.readTextFile(`${vocalDir}/${file.name}`).then((saved) => saved.text), file.content);
    }
    assert.equal(await tauri.readTextFile(`${trashDir}/custom_voice.wav`).then((file) => file.text), "previous archived custom WAV",
      "cleanup must not overwrite an existing archived custom file with a newer file sharing its name");
  });
}

async function onlyUnreferencedGeneratedAudioIsMoved(): Promise<void> {
  await withAssemblyProject(async (root) => {
    const vocalDir = `${root}/output/game/vocal`;
    const referencedSource = `${root}/cache/${REFERENCED_AUDIO}`;
    await tauri.writeTextFile(referencedSource, "referenced generated audio");
    await tauri.writeTextFile(`${vocalDir}/${ORPHAN_AUDIO}`, "unreferenced generated audio");

    await assemble(root, { ch0_s1_0: referencedSource });

    assert.equal(await tauri.readTextFile(`${vocalDir}/${REFERENCED_AUDIO}`).then((file) => file.text), "referenced generated audio");
    assert.equal(await tauri.pathExists(`${vocalDir}/${ORPHAN_AUDIO}`), false, "an unreferenced program-generated vocal should leave the export directory");
    assert.equal(await tauri.readTextFile(`${root}/output/.novel2vn/trash/vocal/${ORPHAN_AUDIO}`).then((file) => file.text),
      "unreferenced generated audio", "removed generated vocals must remain recoverable");
  });
}

async function generatedAudioTrashCollisionPreservesBothVersions(): Promise<void> {
  await withAssemblyProject(async (root) => {
    const source = `${root}/output/game/vocal/${ORPHAN_AUDIO}`;
    const trash = `${root}/output/.novel2vn/trash/vocal`;
    await tauri.writeTextFile(source, "new orphan audio");
    await tauri.writeTextFile(`${trash}/${ORPHAN_AUDIO}`, "older archived audio");

    await assemble(root);

    assert.equal(await tauri.readTextFile(`${trash}/${ORPHAN_AUDIO}`).then((file) => file.text), "older archived audio",
      "moving an orphan must not overwrite a previous archive with the same filename");
    const archivedFiles = await readdir(trash, { withFileTypes: true });
    const retained = await Promise.all(archivedFiles.filter((entry) => entry.isFile()).map((entry) => readFile(join(trash, entry.name), "utf8")));
    if (await tauri.pathExists(source)) retained.push((await tauri.readTextFile(source)).text);
    assert(retained.includes("new orphan audio"), "the newly pruned audio must also remain recoverable after a trash-name collision");
  });
}

async function main(): Promise<void> {
  const body = "她推开门，走进春天。";
  const ordinaryBody = "第一章之后，他再没回家。";
  const cases: Array<[string, () => void | Promise<void>]> = [
    ["bookTitleFollowedBySingleNewlineKeepsBody", () => demoPreservesBody(`${CARDS.title}\n${body}`, body, CARDS.title)],
    ["chapterTitleFollowedBySingleNewlineKeepsBody", () => demoPreservesBody(`${CHAPTER.title}\n${body}`, body, CHAPTER.title)],
    ["ordinaryBodyStartingWithChapterWordsIsNotAHeading", () => demoPreservesBody(ordinaryBody, ordinaryBody)],
    ["customAudioStaysInExportAndExistingTrashIsPreserved", customAudioStaysInExportAndExistingTrashIsPreserved],
    ["onlyUnreferencedGeneratedAudioIsMoved", onlyUnreferencedGeneratedAudioIsMoved],
    ["generatedAudioTrashCollisionPreservesBothVersions", generatedAudioTrashCollisionPreservesBothVersions],
  ];
  const failures: string[] = [];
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
  console.log("=== remaining data safety regressions passed ===");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
