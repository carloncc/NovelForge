import { unzlibSync } from "fflate";

/**
 * PNG alpha 探针：判断一张图**到底有没有真正的透明背景**。
 *
 * 为什么不能直接用 `tauri.hasTransparency`（Rust has_transparency / webRuntime.webHasTransparency）：
 * 那个判据是「alpha < 16 的像素占比 > 5%」，它是给「本地抠图前先看这张图是否已经透明」用的保守闸门；
 * 而本文件服务的是另一件事——**回执校验**：请求了 `background:"transparent"` 之后，
 * 判断这条线路到底有没有真的给透明底（不支持时返回的 PNG 连 alpha 通道都没有）。
 * 两者口径不同：主体占满画面时 5% 闸门会把「真透明底」判成不透明（→ 白白回退重画一张），
 * 所以这里单独读 IHDR 颜色类型 + 统计 alpha<250 的像素占比（任何真实透明底都远高于 1%）。
 *
 * 纯 TS 实现（fflate 解 zlib + 手写反滤波），Node / Tauri WebView / 浏览器三端同一份代码、
 * 同一口径，不依赖 Rust 命令，也不需要 canvas——单测里可直接对真实 PNG 字节断言。
 */

/** 单个任务的 alpha 统计（解析不出 PNG 时 colorType / translucentRatio 为 null） */
export interface PngAlphaStats {
  /** IHDR 颜色类型：0=灰度 2=RGB 3=调色板 4=灰度+alpha 6=RGBA；非 PNG/损坏为 null */
  colorType: number | null;
  /** 是否带 alpha 通道（颜色类型 4/6，或调色板带 tRNS 块） */
  hasAlphaChannel: boolean;
  /** alpha < 250 的像素占比（0~1）；未能逐像素解码时为 null */
  translucentRatio: number | null;
  /** 是否成功逐像素解码（false = 只能靠 colorType 判断，比例不可信） */
  decoded: boolean;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** 逐像素解码的像素数上限（防超大图把内存打爆；超过就只报 colorType，不报比例） */
const MAX_DECODE_PIXELS = 64 * 1024 * 1024;

/** base64 → 字节（Node 用 Buffer，浏览器用 atob；与项目其它 base64 工具同口径） */
function base64ToBytes(dataB64: string): Uint8Array | null {
  const clean = (dataB64 ?? "").replace(/\s+/g, "").replace(/^data:[^,]*,/, "");
  if (!clean) return null;
  try {
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(clean, "base64"));
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** 通道数（按颜色类型） */
function channelsOf(colorType: number): number {
  switch (colorType) {
    case 0: return 1;
    case 2: return 3;
    case 3: return 1;
    case 4: return 2;
    case 6: return 4;
    default: return 0;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** PNG 反滤波（就地）：filter 0~4，逐扫描行 */
function unfilter(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array | null {
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) return null;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[up + x] : 0;
      const c = y > 0 && x >= bpp ? out[up + x - bpp] : 0;
      let value: number;
      switch (filter) {
        case 0: value = v; break;
        case 1: value = v + a; break;
        case 2: value = v + b; break;
        case 3: value = v + ((a + b) >> 1); break;
        case 4: value = v + paeth(a, b, c); break;
        default: return null;
      }
      out[dst + x] = value & 0xff;
    }
  }
  return out;
}

/**
 * 读 PNG 的 alpha 情况：IHDR 颜色类型（6=RGBA / 4=灰度+alpha / 2=RGB …）+ alpha<250 的像素占比。
 * 非 PNG（JPEG/WebP/GIF）或解析失败时返回 colorType=null、hasAlphaChannel=false —— 这类格式
 * 在「请求透明底」的语境下等同于「该线路没给透明底」。
 */
export function pngAlphaStats(dataB64: string): PngAlphaStats {
  const bytes = base64ToBytes(dataB64);
  const empty: PngAlphaStats = { colorType: null, hasAlphaChannel: false, translucentRatio: null, decoded: false };
  if (!bytes || bytes.length < 8 + 25) return empty;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return empty;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawTrns = false;
  const idat: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const dataStart = offset + 8;
    if (dataStart + length > bytes.length) break;
    if (type === "IHDR") {
      if (length < 13) return empty;
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === "tRNS") {
      sawTrns = true;
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(dataStart, dataStart + length));
    } else if (type === "IEND") {
      break;
    }
    offset = dataStart + length + 4; // 跳过 CRC
  }
  if (colorType < 0) return empty;

  const channels = channelsOf(colorType);
  const hasAlphaChannel = colorType === 4 || colorType === 6 || (colorType === 3 && sawTrns);
  const stats: PngAlphaStats = { colorType, hasAlphaChannel, translucentRatio: null, decoded: false };
  // 逐像素解码只支持 8bit 非隔行（模型产物即此形态）；其余情况只报颜色类型
  if (!channels || bitDepth !== 8 || interlace !== 0 || !idat.length) return stats;
  if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) return stats;

  let raw: Uint8Array;
  try {
    const merged = new Uint8Array(idat.reduce((n, chunk) => n + chunk.length, 0));
    let cursor = 0;
    for (const chunk of idat) { merged.set(chunk, cursor); cursor += chunk.length; }
    raw = unzlibSync(merged);
  } catch {
    return stats;
  }
  const pixels = unfilter(raw, width, height, channels);
  if (!pixels) return stats;
  stats.decoded = true;

  const total = width * height;
  if (!hasAlphaChannel) {
    stats.translucentRatio = 0;
    return stats;
  }
  const alphaIndex = colorType === 6 ? 3 : colorType === 4 ? 1 : -1;
  let translucent = 0;
  if (alphaIndex >= 0) {
    for (let i = alphaIndex; i < total * channels; i += channels) {
      if (pixels[i] < 250) translucent++;
    }
  } else {
    // 调色板 + tRNS：解码后是索引值，需要 tRNS 表才能定 alpha，这里不做（保守判为不透明）
    stats.translucentRatio = 0;
    return stats;
  }
  stats.translucentRatio = translucent / Math.max(1, total);
  return stats;
}

/**
 * 「透明底占比」下限：低于它即认为这条线路**忽略了** `background:"transparent"`。
 *
 * 实测口径：真透明底的产物背景占比通常 >10%（立绘四周留白 + 发丝缝隙），
 * 而被忽略时返回的 RGBA 图 alpha 恒为 255 → 比例恰好 0。
 * 取 1% 是刻意偏宽松的下限——宁可把「主体占满画面」判成支持（后续仍走本地抠图兜底），
 * 也不要把真透明底误判成不支持、白烧一次重画。
 */
export const TRANSPARENT_ALPHA_MIN_RATIO = 0.01;

/**
 * 这张回执图是否说明线路忽略了透明底参数：没有 alpha 通道，或带 alpha 却几乎无透明像素
 * （JPEG/WebP 等非 PNG 产物同样按「没给透明底」处理）。
 */
export function transparentBackgroundIgnored(
  stats: PngAlphaStats,
  minRatio: number = TRANSPARENT_ALPHA_MIN_RATIO,
): boolean {
  if (stats.colorType === null) return true;
  if (!stats.hasAlphaChannel) return true;
  if (stats.translucentRatio === null) return false; // 解不出比例时不敢否决（宁可继续走透明底 + 本地兜底）
  return stats.translucentRatio < minRatio;
}
