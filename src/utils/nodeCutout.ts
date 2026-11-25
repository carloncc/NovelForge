/**
 * Node 无头管线的实底抠除（纯 TS，fflate 解压，无任何 Node 专属依赖，三端可加载）。
 *
 * 为什么存在：tauri.cutoutImage 的 Node 分支此前**原样返回并谎报 method:"chroma"**——
 * 无头跑管线时绿幕/黑底成品被当「已抠图」写盘，带底立绘直接进游戏
 * （与 hasTransparency 恒 true 同族的无头缺陷；实测铁皮城堡 27 张黑/白底立绘上台）。
 *
 * 算法：flood-fill 自四边向内扩散，移除与「边缘基准底色」一致（容差内）的连通区域——
 * 对纯绿幕、纯黑、纯白回执底都有效（纯色底在生成提示词中是显式约束）；
 * 抠不动/疑似过抠时**保留原图并如实上报 method**，不伪造成功。
 */
import { unzlibSync, zlibSync } from "fflate";

export interface CutoutResult {
  dataB64: string;
  method: string;
}

interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** base64 → 字节（Node Buffer / 浏览器 atob 双兼容） */
function base64ToBytes(dataB64: string): Uint8Array {
  const clean = (dataB64 ?? "").replace(/\s+/g, "").replace(/^data:[^,]*,/, "");
  if (!clean) return new Uint8Array();
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(clean, "base64"));
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** PNG 解码（8bit 非隔行，颜色类型 2=RGB / 6=RGBA；其余返回 null 按原图保留） */
function decodePng(raw: Uint8Array): DecodedPng | null {
  if (raw.length < 8 || PNG_SIGNATURE.some((b, i) => raw[i] !== b)) return null;
  let pos = 8;
  let width = 0, height = 0, colorType = 0, bitDepth = 0, interlace = 0;
  const idat: Uint8Array[] = [];
  let seenIhdr = false;
  while (pos + 8 <= raw.length) {
    const len = (raw[pos] << 24) | (raw[pos + 1] << 16) | (raw[pos + 2] << 8) | raw[pos + 3];
    const type = String.fromCharCode(raw[pos + 4], raw[pos + 5], raw[pos + 6], raw[pos + 7]);
    const data = raw.subarray(pos + 8, pos + 8 + len);
    if (data.length < len) return null;
    if (type === "IHDR") {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      seenIhdr = true;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!seenIhdr || !idat.length) return null;
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
  if (width <= 0 || height <= 0 || width * height > 64 * 1024 * 1024) return null;
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  let inflated: Uint8Array;
  try {
    inflated = unzlibSync(new Uint8Array(BufferConcat(idat)));
  } catch {
    return null;
  }
  if (inflated.length < height * (stride + 1)) return null;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const row = inflated.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      cur[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * channels;
      rgba[o] = cur[s];
      rgba[o + 1] = cur[s + 1];
      rgba[o + 2] = cur[s + 2];
      rgba[o + 3] = channels === 4 ? cur[s + 3] : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, rgba };
}

function BufferConcat(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 12);
  new DataView(out.buffer).setUint32(0, payload.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  new DataView(out.buffer).setUint32(8 + payload.length, crc32(out.subarray(4, 8 + payload.length)));
  return out;
}

/** RGBA → PNG（行 filter 0，zlib level 9） */
function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = new Uint8Array(PNG_SIGNATURE);
  const idat = zlibSync(raw, { level: 9 });
  const parts = [signature, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array())];
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 透明 PNG 合成到纯色底（编辑端点重试用：绿幕基准保身份 + 回执色度键可抠）。
 *  非透明图/解析失败返回 null，由调用方走原路径。 */
export function compositeSolidColor(dataB64: string, rgb: [number, number, number]): string | null {
  const raw = base64ToBytes(dataB64);
  const decoded = decodePng(raw);
  if (!decoded) return null;
  const { width, height, rgba } = decoded;
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    const a = rgba[o + 3];
    if (a >= 250) continue;
    const al = a / 255;
    for (let ch = 0; ch < 3; ch++) {
      rgba[o + ch] = Math.round(rgba[o + ch] * al + rgb[ch] * (1 - al));
    }
    rgba[o + 3] = 255;
  }
  return bytesToBase64(encodePng(width, height, rgba));
}

/** 实底抠除主入口：dataB64 进、{dataB64, method} 出。method 语义与 Rust/Web 对齐：
 *  chroma=成功 / skip-dark=深色底保留 / skip-overcut=疑似过抠保留。 */
export function nodeCutoutImage(dataB64: string, threshold = 40): CutoutResult {
  const raw = base64ToBytes(dataB64);
  const decoded = decodePng(raw);
  // 非 PNG / 暂不支持的编码：保留原图，不伪造成功（浅色按 overcut 语义上报，避免误报"深色底"）
  if (!decoded) return { dataB64, method: "skip-overcut" };
  const { width, height, rgba } = decoded;
  const pixels = width * height;
  // 已带真透明的图不该走到这里（上游 hasTransparency 已拦截），防御性放行
  let existingAlpha = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] < 250) existingAlpha++;
  if (existingAlpha / pixels >= 0.01) return { dataB64, method: "chroma" };

  const at = (x: number, y: number): number => (y * width + x) * 4;
  // 边界基准底色：整圈边界像素均值 + 共识度（贴近基准色的边界像素占比）。
  // 旧口径只比四角，会把「同色系平滑渐变底」（如编辑端点回执的白底晕影，实测边缘 216~254 递变）
  // 误判成非均匀底而保留；共识度 ≥99% 才动手，四角出现异色块（如 ≤98.4%）仍会被拦下。
  let sumR = 0, sumG = 0, sumB = 0, borderCount = 0;
  for (let x = 0; x < width; x++) {
    let o = at(x, 0);
    sumR += rgba[o]; sumG += rgba[o + 1]; sumB += rgba[o + 2];
    o = at(x, height - 1);
    sumR += rgba[o]; sumG += rgba[o + 1]; sumB += rgba[o + 2];
    borderCount += 2;
  }
  for (let y = 0; y < height; y++) {
    let o = at(0, y);
    sumR += rgba[o]; sumG += rgba[o + 1]; sumB += rgba[o + 2];
    o = at(width - 1, y);
    sumR += rgba[o]; sumG += rgba[o + 1]; sumB += rgba[o + 2];
    borderCount += 2;
  }
  const kr = Math.round(sumR / borderCount);
  const kg = Math.round(sumG / borderCount);
  const kb = Math.round(sumB / borderCount);
  const isDarkBg = kr < 45 && kg < 45 && kb < 45;
  // #1612 深色底一律拒绝硬抠（与 Rust/Web 的 skip-dark 同口径）：
  // 黑/墨蓝底与深色衣物/头发同处一个容差带，flood/spill 会把主体抠成破洞
  // （实测：编辑端点压黑底的差分被硬抠后腰下服装大面积缺失）。
  // 保留原图交由上游（编辑回执校验 / 透明底生图回退）重制，宁可不抠也不伤主体。
  if (isDarkBg) return { dataB64, method: "skip-dark" };
  const nearAvg = (o: number): boolean =>
    Math.abs(rgba[o] - kr) + Math.abs(rgba[o + 1] - kg) + Math.abs(rgba[o + 2] - kb) <= threshold * 2.5;
  let consensus = 0;
  for (let x = 0; x < width; x++) {
    if (nearAvg(at(x, 0))) consensus++;
    if (nearAvg(at(x, height - 1))) consensus++;
  }
  for (let y = 0; y < height; y++) {
    if (nearAvg(at(0, y))) consensus++;
    if (nearAvg(at(width - 1, y))) consensus++;
  }
  if (consensus / borderCount < 0.99) {
    return { dataB64, method: isDarkBg ? "skip-dark" : "skip-overcut" };
  }

  // flood-fill：自边界所有「接近基准底色」的像素向内扩散
  const removed = new Uint8Array(pixels);
  const stack: number[] = [];
  const near = (o: number, tol: number): boolean =>
    Math.abs(rgba[o] - kr) + Math.abs(rgba[o + 1] - kg) + Math.abs(rgba[o + 2] - kb) <= tol;
  const push = (x: number, y: number): void => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const p = y * width + x;
    if (removed[p]) return;
    if (near(p * 4, threshold * 3)) {
      removed[p] = 1;
      stack.push(p);
    }
  };
  for (let x = 0; x < width; x++) {
    push(x, 0);
    push(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    push(0, y);
    push(width - 1, y);
  }
  while (stack.length) {
    const p = stack.pop() as number;
    const x = p % width;
    const y = (p / width) | 0;
    push(x - 1, y);
    push(x + 1, y);
    push(x, y - 1);
    push(x, y + 1);
  }
  let removedCount = 0;
  for (let p = 0; p < pixels; p++) if (removed[p]) removedCount++;
  const removedRatio = removedCount / pixels;
  // 疑似过抠（主体没了）或几乎没抠动（不是这种底色）→ 保留原图，如实上报
  if (removedRatio > 0.9) return { dataB64, method: "skip-overcut" };
  if (removedRatio < 0.05) return { dataB64, method: isDarkBg ? "skip-dark" : "skip-overcut" };

  // 边缘去污：未移除但「更接近底色」且与移除区相邻的像素，一并清透（压黑/白边）
  const spill = new Uint8Array(pixels);
  const stack2: number[] = [];
  const near2 = (o: number): boolean =>
    Math.abs(rgba[o] - kr) + Math.abs(rgba[o + 1] - kg) + Math.abs(rgba[o + 2] - kb) <= threshold * 4.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (removed[p]) continue;
      if (!near2(p * 4)) continue;
      if ((x > 0 && removed[p - 1]) || (x < width - 1 && removed[p + 1])
        || (y > 0 && removed[p - width]) || (y < height - 1 && removed[p + width])) {
        spill[p] = 1;
        stack2.push(p);
      }
    }
  }
  while (stack2.length) {
    const p = stack2.pop() as number;
    const x = p % width;
    const y = (p / width) | 0;
    const trySpill = (q: number, qx: number, qy: number): void => {
      if (qx < 0 || qx >= width || qy < 0 || qy >= height) return;
      if (removed[q] || spill[q]) return;
      if (!near2(q * 4)) return;
      spill[q] = 1;
      stack2.push(q);
    };
    trySpill(p - 1, x - 1, y);
    trySpill(p + 1, x + 1, y);
    trySpill(p - width, x, y - 1);
    trySpill(p + width, x, y + 1);
  }

  // 写 alpha：移除/污染区清透，其余保持不透明（实底抠图不需要中间值）
  for (let p = 0; p < pixels; p++) {
    if (removed[p] || spill[p]) rgba[p * 4 + 3] = 0;
  }
  // 去绿边（despill）：色度键残留的半绿边缘像素（绿混入衣物/发丝的过渡带）——
  // 毗邻清透区且绿色显著高于红蓝的像素，把绿压回红蓝均值（实测：腰部条状绿影、袖口绿镂空）。
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (removed[p] || spill[p]) continue;
      const o = p * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      if (g <= Math.max(r, b) + 18) continue; // 绿色不显著，无需 despill
      // 只处理与清透区接壤的像素（2px 邻域），避免误伤画面里本来就带绿色的主体
      let nearHole = false;
      for (let dy = -2; dy <= 2 && !nearHole; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const q = ny * width + nx;
          if (removed[q] || spill[q]) { nearHole = true; break; }
        }
      }
      if (!nearHole) continue;
      // despill：显著偏绿的像素压回红蓝均值
      if (g > Math.max(r, b) + 18) rgba[o + 1] = Math.min(g, Math.round((r + b) / 2) + 22);
      // 半透明绿边（alpha<250 且显著偏绿，实测手腕伪影）：既压色又清透——
      // 色度键软边缘的绿半影留在成品上就是"绿色透明伪影"
      if (rgba[o + 3] < 250 && g > Math.max(r, b) + 18) rgba[o + 3] = 0;
    }
  }
  const encoded = encodePng(width, height, rgba);
  return { dataB64: bytesToBase64(encoded), method: "chroma" };
}
