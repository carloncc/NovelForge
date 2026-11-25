/** 配音文件名：v_<key>_<voiceFp>_<textHash>.<ext>。key 可含下划线，摘要为 base36。 */
export function splitVocalFileName(fileName: string): { key: string; fp: string; hash: string } | null {
  const base = (fileName.split(/[\\/]/).pop() || "").replace(/\.(mp3|ogg|opus|wav|flac|m4a)$/i, "");
  const m = /^v_(.+)_([0-9a-z]+)_([0-9a-z]+)$/.exec(base);
  return m ? { key: m[1], fp: m[2], hash: m[3] } : null;
}

/** 只有符合生成器的位置键与内容摘要的音频才参与自动清理。 */
export function isGeneratedVocalFileName(fileName: string): boolean {
  if (!/\.(mp3|ogg|opus|wav|flac|m4a)$/i.test(fileName)) return false;
  const parts = splitVocalFileName(fileName);
  return !!parts && /^ch\d+_[\w-]*_\d+(?:_p\d+)?$/.test(parts.key)
    && parts.fp.length <= 7 && parts.hash.length <= 7;
}
