/**
 * 音色库的白名单化 + 旁白音色可配（2026-10-21，铁皮城堡 2054 事故回归）。
 *
 * 现场：`config.json` 的 `extra.voiceLibrary` 里混进了一批**厂商侧不存在的对称命名**
 * （`male-qn-chengshu` / `female-qn-qingxin` / `male-qn-yange` …），而 buildVoiceJobs
 * 只校验「在不在库里」——库里既然有假 id，校验就形同虚设：三个主角的每句台词都先 400
 * `voice id not exist (code 2054)` 再回退默认音色，最后全片一个嗓子、日志刷屏。
 */
import { narratorVoiceFor, sanitizeVoiceLibrary } from "../src/stores/config";
import { buildVoiceJobs } from "../src/core/voice";
import type { ApiConfig, ChapterScript } from "../src/core/types";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const minimax: ApiConfig = {
  id: "tts1",
  name: "语音模型",
  baseUrl: "https://api.minimaxi.com",
  apiKey: "sk-test",
  model: "speech-2.8-hd",
  adapter: "minimax-tts",
  extra: {},
};

const openaiLike: ApiConfig = {
  id: "tts2",
  name: "OpenAI 兼容",
  baseUrl: "https://api.siliconflow.cn/v1",
  apiKey: "sk-test",
  model: "FunAudioLLM/CosyVoice2-0.5B",
  adapter: "openai-tts",
  extra: {},
};

// 1) MiniMax 通道：假 id 必须被剔除，官方 id 必须保留
{
  const lib = ["male-qn-chengshu", "male-qn-badao", "female-qn-qingxin", "female-shaonv", "female-yujie"];
  const out = sanitizeVoiceLibrary(minimax, lib);
  assert(out.includes("male-qn-badao"), "官方男声应保留");
  assert(out.includes("female-shaonv") && out.includes("female-yujie"), "官方女声应保留");
  assert(!out.includes("male-qn-chengshu"), "假 id male-qn-chengshu 必须被剔除");
  assert(!out.includes("female-qn-qingxin"), "假 id female-qn-qingxin 必须被剔除");
  assert(out.length === 3, `剔除后应剩 3 个（实际 ${out.length}）`);
}

// 2) 非 MiniMax 通道：音色 id 由厂商自定（含克隆音色），一个都不能动
{
  const lib = ["FunAudioLLM/CosyVoice2-0.5B", "my-cloned-voice-01"];
  const out = sanitizeVoiceLibrary(openaiLike, lib);
  assert(out.length === 2, "非 MiniMax 通道不应过滤任何音色");
}

// 3) 全被剔除时回退官方中文音色表，保证配音仍可用（而不是直接报「音色库为空」）
{
  const out = sanitizeVoiceLibrary(minimax, ["male-qn-chengshu", "female-qn-qingxin"]);
  assert(out.length > 0, "全被剔除时必须回退官方音色表");
  assert(out.every((id) => id.length > 0), "回退表里不能有空 id");
}

// 4) 旁白音色：显式配置且合法 > 库首项；非法/缺失一律回退库首项
{
  const lib = ["male-qn-qingse", "female-tianmei", "male-qn-badao"];
  const withExplicit: ApiConfig = { ...minimax, extra: { narratorVoice: "female-tianmei" } };
  assert(narratorVoiceFor(withExplicit, lib) === "female-tianmei", "显式旁白音色应生效");
  const badExplicit: ApiConfig = { ...minimax, extra: { narratorVoice: "not-in-lib" } };
  assert(narratorVoiceFor(badExplicit, lib) === lib[0], "非法旁白音色应回退库首项");
  assert(narratorVoiceFor(minimax, lib) === lib[0], "未配置时保持旧行为（库首项）");
}

// 5) buildVoiceJobs：旁白行必须用 narratorVoice，对话行必须用角色音色
{
  const chapters = [
    {
      chapter: 0,
      title: "第一章",
      scenes: [
        {
          id: "s1",
          location: "城墙",
          atmosphere: "",
          time: "",
          bgPrompt: "",
          bgm: "",
          itemEvents: [],
          lines: [
            { type: "narration", text: "夜班的第七分钟，铁皮墙开始敲。" },
            { type: "dialogue", characterId: "lin", text: "又是三二。", emotion: "normal" },
          ],
        },
      ],
    },
  ] as unknown as ChapterScript[];

  const cfg: ApiConfig = {
    ...minimax,
    extra: { voiceLibrary: ["male-qn-qingse", "female-tianmei"], narratorVoice: "female-tianmei" },
  };
  const characters = [
    { id: "lin", name: "沈岩", gender: "male", voiceName: "male-qn-qingse", isNpc: false },
  ] as never[];

  const jobs = buildVoiceJobs(cfg, chapters, characters);
  assert(jobs.length === 2, `应产出 2 条 job（实际 ${jobs.length}）`);
  const narration = jobs.find((j) => j.charId === "narrator");
  const dialogue = jobs.find((j) => j.charId === "lin");
  assert(!!narration && narration.voice === "female-tianmei", `旁白应用 narratorVoice（实际 ${narration?.voice}）`);
  assert(!!dialogue && dialogue.voice === "male-qn-qingse", `对话应用角色音色（实际 ${dialogue?.voice}）`);
}

console.log("unit-voice-library: OK（5 组断言全部通过）");
