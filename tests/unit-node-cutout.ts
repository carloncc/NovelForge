/**
 * nodeCutoutImage（Node 无头实底抠除）回归。
 *
 * 背景：tauri.cutoutImage 的 Node 分支曾原样返回并谎报 method:"chroma"，
 * 无头跑管线时绿幕/黑底/白底成品被当「已抠图」写盘直接进游戏（实测铁皮城堡 27 张带底立绘）。
 * 断言四件事：① 纯色底（绿/黑/白）能抠出真 alpha；② 非均匀底保留原图；
 * ③ 疑似过抠保留原图；④ 回执 method 如实（不伪造 chroma）。
 */
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import zlib from "node:zlib";
import { nodeCutoutImage } from "../src/utils/nodeCutout";
import { pngAlphaStats } from "../src/utils/pngAlpha";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/* ---- 最小 PNG 构造 ---- */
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
/** 40x40：四边 6px 纯色底 + 中间 28x28 主体色块 */
function makeSprite(bg: [number, number, number], subject: [number, number, number]): Buffer {
  const w = 40, h = 40;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const inside = x >= 6 && x < w - 6 && y >= 6 && y < h - 6;
      const c = inside ? subject : bg;
      const o = row + 1 + x * 3;
      raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(zlib.deflateSync(raw))),
    chunk("IEND", new Uint8Array()),
  ]);
}

async function main(): Promise<void> {
  // ① 绿幕 → 抠出真 alpha
  const green = makeSprite([0, 255, 0], [90, 60, 40]);
  let res = nodeCutoutImage(green.toString("base64"));
  assert(res.method === "chroma", `绿幕应抠成功，method=${res.method}`);
  let stats = pngAlphaStats(res.dataB64);
  assert(stats.colorType === 6 && stats.decoded, "结果应为可解码 RGBA");
  assert((stats.translucentRatio ?? 0) > 0.5, `绿幕抠除后透明占比应过半，实际 ${stats.translucentRatio}`);

  // ② 黑底 → 一律拒绝硬抠（skip-dark：黑底与深色衣物同容差带，硬抠吃主体——实测事故）；
  //    由上游编辑回执校验/透明底生图回退重制，宁可不抠也不伤人物
  const black = makeSprite([10, 10, 12], [180, 150, 120]);
  res = nodeCutoutImage(black.toString("base64"));
  assert(res.method === "skip-dark", `黑底应拒绝硬抠（skip-dark），method=${res.method}`);
  assert(res.dataB64 === black.toString("base64"), "黑底应保留原图字节");

  // ③ 白底 → 抠出真 alpha（figure_shenyan_scared 那张）
  const white = makeSprite([250, 250, 250], [60, 80, 120]);
  res = nodeCutoutImage(white.toString("base64"));
  assert(res.method === "chroma", `白底应抠成功，method=${res.method}`);
  stats = pngAlphaStats(res.dataB64);
  assert((stats.translucentRatio ?? 0) > 0.5, `白底抠除后透明占比应过半，实际 ${stats.translucentRatio}`);

  // ④ 非均匀底（边界出现异色块）→ 保留原图 + 如实上报
  const unevenB64 = (() => {
    // 直接手绘一个四角异色 PNG：底色绿、左上 10x10 红块
    const w = 40, h = 40;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) {
      const row = y * (w * 3 + 1);
      raw[row] = 0;
      for (let x = 0; x < w; x++) {
        const inside = x >= 6 && x < w - 6 && y >= 6 && y < h - 6;
        const cornerRed = x < 10 && y < 10;
        const c = cornerRed ? [220, 30, 30] : inside ? [90, 60, 40] : [0, 255, 0];
        const o = row + 1 + x * 3;
        raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2];
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", new Uint8Array(zlib.deflateSync(raw))),
      chunk("IEND", new Uint8Array()),
    ]).toString("base64");
  })();
  res = nodeCutoutImage(unevenB64);
  assert(res.method !== "chroma", `四角异色不得伪造抠图成功，method=${res.method}`);
  assert(res.dataB64 === unevenB64, "非均匀底应保留原图字节");

  // ⑤ 疑似过抠（主体几乎不存在：几乎整图都是底色）→ 保留原图
  const w2 = 40, h2 = 40;
  const raw2 = Buffer.alloc((w2 * 3 + 1) * h2);
  for (let y = 0; y < h2; y++) {
    const row = y * (w2 * 3 + 1);
    raw2[row] = 0;
    for (let x = 0; x < w2; x++) {
      const inside = x >= 19 && x < 21 && y >= 19 && y < 21; // 2x2 主体
      const c = inside ? [90, 60, 40] : [0, 255, 0];
      const o = row + 1 + x * 3;
      raw2[o] = c[0]; raw2[o + 1] = c[1]; raw2[o + 2] = c[2];
    }
  }
  const ihdr2 = Buffer.alloc(13);
  ihdr2.writeUInt32BE(w2, 0);
  ihdr2.writeUInt32BE(h2, 4);
  ihdr2[8] = 8; ihdr2[9] = 2;
  const overcut = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr2),
    chunk("IDAT", new Uint8Array(zlib.deflateSync(raw2))),
    chunk("IEND", new Uint8Array()),
  ]).toString("base64");
  res = nodeCutoutImage(overcut);
  assert(res.method === "skip-overcut", `主体过小应判过抠保留，method=${res.method}`);
  assert(res.dataB64 === overcut, "过抠保护应保留原图字节");

  // ⑥ 平滑渐变底（编辑端点回执的白底晕影，边缘 254→216 递变）→ 仍应抠除
  const w3 = 40, h3 = 40;
  const raw3 = Buffer.alloc((w3 * 3 + 1) * h3);
  for (let y = 0; y < h3; y++) {
    const row = y * (w3 * 3 + 1);
    raw3[row] = 0;
    for (let x = 0; x < w3; x++) {
      const inside = x >= 6 && x < w3 - 6 && y >= 6 && y < h3 - 6;
      // 平滑晕影：亮度随离中心距离衰减
      const dx = (x - w3 / 2) / (w3 / 2), dy = (y - h3 / 2) / (h3 / 2);
      const dist = Math.min(1, Math.sqrt(dx * dx + dy * dy));
      const v = Math.round(254 - dist * 38); // 中心 254 → 边缘 216
      const c = inside ? [90, 60, 40] : [v, v, v];
      const o = row + 1 + x * 3;
      raw3[o] = c[0]; raw3[o + 1] = c[1]; raw3[o + 2] = c[2];
    }
  }
  const ihdr3 = Buffer.alloc(13);
  ihdr3.writeUInt32BE(w3, 0);
  ihdr3.writeUInt32BE(h3, 4);
  ihdr3[8] = 8; ihdr3[9] = 2;
  const vignette = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr3),
    chunk("IDAT", new Uint8Array(zlib.deflateSync(raw3))),
    chunk("IEND", new Uint8Array()),
  ]).toString("base64");
  res = nodeCutoutImage(vignette);
  assert(res.method === "chroma", `平滑渐变白底应抠成功（共识度口径），method=${res.method}`);
  stats = pngAlphaStats(res.dataB64);
  assert((stats.translucentRatio ?? 0) > 0.5, `渐变底抠除后透明占比应过半，实际 ${stats.translucentRatio}`);

  // ⑧ 去绿边（despill）：绿幕过渡带的半绿像素与主体同存——与清透区接壤且绿色显著者压回红蓝均值
  const w4 = 24, h4 = 24;
  const raw4 = Buffer.alloc((w4 * 3 + 1) * h4);
  for (let y = 0; y < h4; y++) {
    const row = y * (w4 * 3 + 1);
    raw4[row] = 0;
    for (let x = 0; x < w4; x++) {
      // 主体 6..18；主体外发一圈"半绿污染带"（绿掺 30% 衣物色）；再外纯绿
      const inside = x >= 6 && x < w4 - 6 && y >= 6 && y < h4 - 6;
      const fringe = !inside && x >= 4 && x < w4 - 4 && y >= 4 && y < h4 - 4;
      let c: number[];
      if (inside) c = [90, 60, 40];
      else if (fringe) c = [Math.round(27 + 0.3 * 90), Math.round(178 + 0.3 * 60), Math.round(12 + 0.3 * 40)]; // 30% 衣物混 70% 绿
      else c = [0, 255, 0];
      const o = row + 1 + x * 3;
      raw4[o] = c[0]; raw4[o + 1] = c[1]; raw4[o + 2] = c[2];
    }
  }
  const ihdr4 = Buffer.alloc(13);
  ihdr4.writeUInt32BE(w4, 0); ihdr4.writeUInt32BE(h4, 4); ihdr4[8] = 8; ihdr4[9] = 2;
  const fringePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr4),
    chunk("IDAT", new Uint8Array(zlib.deflateSync(raw4))),
    chunk("IEND", new Uint8Array()),
  ]).toString("base64");
  res = nodeCutoutImage(fringePng);
  assert(res.method === "chroma", `带绿边污染带的绿幕应抠成功，method=${res.method}`);
  {
    // 验证 despill：抠完结果里不再有"绿显著高于红蓝"的像素
    const out = Buffer.from(res.dataB64, "base64");
    let pos = 8, ow = 0, oh = 0, oct = 0;
    const oidat: Buffer[] = [];
    while (pos < out.length) {
      const len = out.readUInt32BE(pos);
      const type = out.toString("ascii", pos + 4, pos + 8);
      const d = out.subarray(pos + 8, pos + 8 + len);
      if (type === "IHDR") { ow = d.readUInt32BE(0); oh = d.readUInt32BE(4); oct = d[9]; }
      else if (type === "IDAT") oidat.push(d);
      pos += 12 + len;
    }
    assert(oct === 6, "结果应为 RGBA");
    const ostride = ow * 4;
    const oinf = zlib.inflateSync(Buffer.concat(oidat));
    let greenFringe = 0;
    let prevR = Buffer.alloc(ostride), curR = Buffer.alloc(ostride);
    for (let y = 0; y < oh; y++) {
      const ft = oinf[y * (ostride + 1)];
      const row = oinf.subarray(y * (ostride + 1) + 1, y * (ostride + 1) + 1 + ostride);
      for (let x = 0; x < ostride; x++) {
        const a = x >= 4 ? curR[x - 4] : 0, b = prevR[x], c = x >= 4 ? prevR[x - 4] : 0;
        let v = row[x];
        if (ft === 1) v = (v + a) & 0xff;
        else if (ft === 2) v = (v + b) & 0xff;
        else if (ft === 3) v = (v + ((a + b) >> 1)) & 0xff;
        else if (ft === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        curR[x] = v;
      }
      for (let x = 0; x < ow; x++) {
        const o = x * 4;
        const r = curR[o], g = curR[o + 1], b = curR[o + 2], al = curR[o + 3];
        if (al > 200 && g > Math.max(r, b) + 40) greenFringe++;
      }
      [prevR, curR] = [curR, prevR];
    }
    assert(greenFringe === 0, `despill 后不应残留绿显著像素，实际 ${greenFringe}`);
  }

  // ⑨ 非 PNG 输入 → 保留原图
  const junk = "not a png at all";
  res = nodeCutoutImage(Buffer.from(junk).toString("base64"));
  assert(res.method === "skip-overcut" && res.dataB64 === Buffer.from(junk).toString("base64"), "非 PNG 应原样保留");

  rmSync(`${process.cwd()}/tests/.tmp-node-cutout`, { recursive: true, force: true });
  mkdirSync(`${process.cwd()}/tests/.tmp-node-cutout`, { recursive: true });
  writeFileSync(`${process.cwd()}/tests/.tmp-node-cutout/probe.png`, Buffer.from(res.dataB64, "base64"));
  rmSync(`${process.cwd()}/tests/.tmp-node-cutout`, { recursive: true, force: true });
  console.log("=== nodeCutout 实底抠图测试通过（绿/黑/白底抠除、非均匀底与过抠保护、如实上报 method）===");
}

main().catch((error) => {
  console.error("unit-node-cutout failed:", error);
  process.exit(1);
});
