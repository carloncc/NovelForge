/** 按文件扩展名推断图片 MIME（图像生成 / 参考图上传共用） */
export function imageMimeForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/png";
}

/** Sniff only the header so reference MIME and generated file extensions use the same bytes. */
export function detectedImageExtension(dataB64: string): string | null {
  try {
    const head = dataB64.replace(/^data:[^,]*,/, "").replace(/\s+/g, "").slice(0, 32);
    const bytes = typeof Buffer !== "undefined"
      ? new Uint8Array(Buffer.from(head, "base64"))
      : Uint8Array.from(atob(head), (c) => c.charCodeAt(0));
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "webp";
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "gif";
    return null;
  } catch {
    return null;
  }
}

export function imageMimeForBase64(dataB64: string, fallback = "image/png"): string {
  const extension = detectedImageExtension(dataB64);
  if (extension) return imageMimeForPath(`image.${extension}`);
  return /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataB64.trim())?.[1] ?? fallback;
}
