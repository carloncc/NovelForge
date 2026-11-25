/**
 * imageSizeMatches 三态 + 同比例放缩回归（#1489 / #1611）。
 *
 * #1611 背景：某 gpt-image-2 中转对**方形**请求（1024×1024）回执 1254×1254（横版尺寸准确），
 * 旧口径判 mismatch → 三视图/立绘/表情/动作/物品整批已付费图**每次运行都被重画**（每次 ~12 元）。
 * 同比例放缩的成品完全可用，只有画幅比例改变（旧竖屏背景占横版任务等）才作废重画。
 */
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import zlib from "node:zlib";
import { tauri } from "../src/utils/tauri";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const ROOT = `${process.cwd().replace(/\\/g, "/")}/tests/.tmp-image-size`;

/* ---- 最小合法 PNG 构造（只需 IHDR 尺寸可被 detectImageSize 解析）---- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, payload: Uint8Array): Uint8Array {
  const out = Buffer.alloc(payload.length + 12);
  out.writeUInt32BE(payload.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(payload).copy(out, 8);
  out.writeUInt32BE(crc32(new Uint8Array(out.subarray(4, 8 + payload.length))), 8 + payload.length);
  return new Uint8Array(out);
}
function makePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const o = row + 1 + x * 4;
      raw[o] = 255; raw[o + 1] = 255; raw[o + 2] = 255; raw[o + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(zlib.deflateSync(raw))),
    chunk("IEND", new Uint8Array()),
  ]);
}

async function main(): Promise<void> {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });

  const put = (name: string, data: Buffer): string => {
    const p = `${ROOT}/${name}`;
    writeFileSync(p, data);
    return p;
  };

  // ① 精确一致 → ok
  const exact = put("exact.png", makePng(64, 64));
  assert((await tauri.imageSizeMatches(exact, 64, 64)) === "ok", "精确尺寸应 ok");

  // ② 同比例放缩（模拟中转回执 1254×1254）→ 必须判 ok（#1611 回归核心）
  const scaled = put("scaled.png", makePng(1254, 1254));
  assert((await tauri.imageSizeMatches(scaled, 1024, 1024)) === "ok", "同比例放缩（1254×1254 vs 1024×1024）应 ok");
  const scaledLandscape = put("scaled-land.png", makePng(1920, 1280));
  assert((await tauri.imageSizeMatches(scaledLandscape, 1536, 1024)) === "ok", "横版同比例放缩应 ok");

  // ③ 画幅比例改变 → 仍判 mismatch（旧竖屏背景占横版任务的场景保留）
  const rotated = put("rotated.png", makePng(64, 128));
  assert((await tauri.imageSizeMatches(rotated, 128, 64)) === "mismatch", "宽高对调应 mismatch");
  const wideVsSquare = put("wide.png", makePng(1280, 720));
  assert((await tauri.imageSizeMatches(wideVsSquare, 1024, 1024)) === "mismatch", "16:9 图占方形任务应 mismatch");

  // ④ 解析不出尺寸 → unknown（保留 #1489 语义）
  const garbage = put("garbage.png", Buffer.from("not a png at all"));
  assert((await tauri.imageSizeMatches(garbage, 1024, 1024)) === "unknown", "非图片应 unknown");

  // ⑤ 目标尺寸缺失（0）不得触发除零：按旧语义 exact=false → mismatch 兜底
  const zero = put("zero.png", makePng(64, 64));
  assert((await tauri.imageSizeMatches(zero, 0, 0)) === "mismatch", "目标 0×0 时不得异常，按 mismatch 兜底");

  rmSync(ROOT, { recursive: true, force: true });
  console.log("=== imageSizeMatches 三态+同比例放缩测试通过 ===");
}

main().catch((error) => {
  console.error("unit-image-size-match failed:", error);
  process.exit(1);
});
