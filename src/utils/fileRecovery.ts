import { tauri } from "./tauri";
import { basename, joinPath } from "./path";

/** 回收同名文件时保留所有版本；只有副本成功保存后才移走源文件。 */
export async function moveToRecovery(source: string, recoveryDir: string): Promise<string> {
  await tauri.mkdirAll(recoveryDir);
  const name = basename(source);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let target = joinPath(recoveryDir, name);
  for (let revision = 1; await tauri.pathExists(target); revision++) {
    target = joinPath(recoveryDir, `${stem}_${revision}${extension}`);
  }
  await tauri.copyFile(source, target);
  await tauri.removePath(source);
  return target;
}
