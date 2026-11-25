import { chromium } from "playwright";
import { createServer } from "node:http";

const BASE = "http://localhost:5199";
const upstream = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, method: req.method, auth: req.headers.authorization ?? "", body: Buffer.concat(chunks).toString("utf8") }));
  });
});
await new Promise((resolve, reject) => {
  upstream.once("error", reject);
  upstream.listen(0, "127.0.0.1", resolve);
});
const upstreamAddress = upstream.address();
if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("local upstream did not bind");
const UPSTREAM_URL = `http://127.0.0.1:${upstreamAddress.port}/echo`;
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? " — " + detail : ""}`);
}

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});

// 1. 页面加载
await page.goto(BASE, { waitUntil: "networkidle" });
await page.waitForTimeout(1500);
check("页面加载", (await page.title()).length > 0 || (await page.locator("body").innerText()).length > 0, (await page.title()) || "");
check("导航栏渲染", (await page.locator("body").innerText()).includes("导入") || (await page.locator("body").innerText()).includes("配置"));
check("无 JS 错误", errors.length === 0, errors.slice(0, 3).join(" | "));

// 2. 页面内模块：虚拟 FS + 模板同步 + 代理 + 预览
const smoke = await page.evaluate(async (upstreamUrl) => {
  const out = {};
  try {
    // vfs 读写
    const vfs = await import("/src/utils/vfsWeb.ts");
    await vfs.vfsWriteTextFile("/app/exports/test/game/scene/a.txt", "hello-web");
    out.vfsRead = await vfs.vfsReadTextFile("/app/exports/test/game/scene/a.txt");
    out.vfsList = (await vfs.vfsListDir("/app/exports/test/game")).map((e) => e.name + (e.isDir ? "/" : ""));

    // 模板树同步（走 dev server）
    await vfs.vfsMkdirAll("/app/template");
    const tauri = await import("/src/utils/tauri.ts");
    const idx = await tauri.tauri.readTextFile("/app/template/index.html");
    out.tplHasHtml = idx.text.includes("<html") || idx.text.includes("<HTML");
    out.tplExists = await tauri.tauri.pathExists("/app/template/assets");
    out.tplList = (await tauri.tauri.listDir("/app/template")).map((e) => e.name).slice(0, 5);

    // 模板 → 项目复制（assembleProject 核心路径）
    await tauri.tauri.copyFile("/app/template/index.html", "/app/exports/test/index.html");
    out.copyOk = (await vfs.vfsReadTextFile("/app/exports/test/index.html")).includes("<html");
    const wind = (await tauri.tauri.listDir("/app/template/game/vocal")).find((entry) => entry.name === "se_wind.wav");
    if (wind) {
      const copiedWind = "/app/exports/test/game/vocal/se_wind.wav";
      await tauri.tauri.copyFile(wind.path, copiedWind);
      out.templateAudioCopied = (await tauri.tauri.readFileBase64(copiedWind)).startsWith("UklGR");
    }

    // 配置持久化
    await tauri.tauri.writeConfig(JSON.stringify({ probe: 1 }));
    out.config = await tauri.tauri.readConfig();

    // HTTP 代理（本地回显服务，避免依赖外网供应商）
    try {
      const res = await tauri.tauri.http({
        method: "POST",
        url: upstreamUrl,
        headers: { Authorization: "Bearer local-test", "Content-Type": "application/json" },
        body: JSON.stringify({ probe: true }),
      });
      const text = new TextDecoder().decode(Uint8Array.from(atob(res.bodyBase64), (c) => c.charCodeAt(0)));
      out.proxy = text.slice(0, 80);
    } catch (e) {
      out.proxy = "ERR " + e.message;
    }

    // 预览：zip 打包上传 → URL
    await vfs.vfsWriteTextFile("/app/exports/test/game/config.txt", "config");
    const pv = await tauri.tauri.startPreviewServer("/app/exports/test");
    out.previewUrl = pv.url;
  } catch (e) {
    out.fatal = e.message;
  }
  return out;
}, UPSTREAM_URL);

check("vfs 写读", smoke.vfsRead === "hello-web", smoke.vfsRead);
check("vfs 列目录", smoke.vfsList?.join(",") === "scene/", smoke.vfsList?.join(","));
check("模板 index.html 同步", smoke.tplHasHtml === true, "");
check("模板目录存在", smoke.tplExists === true, "");
check("模板列表", (smoke.tplList || []).length >= 4, smoke.tplList?.join(","));
check("模板文件复制", smoke.copyOk === true, "");
check("按模板目录项路径复制音效", smoke.templateAudioCopied === true, "");
check("配置持久化", smoke.config === '{"probe":1}', smoke.config);
check("HTTP 代理透传", smoke.proxy?.includes('"ok":true'), smoke.proxy?.slice(0, 60));
check("预览上传 URL", smoke.previewUrl?.includes("/test/index.html"), smoke.previewUrl);
check("预览与应用不同源", smoke.previewUrl && new URL(smoke.previewUrl).origin !== new URL(BASE).origin, smoke.previewUrl);
check("冒烟无致命错误", !smoke.fatal, smoke.fatal ?? "");

const unauthorized = await page.request.post(`${BASE}/__novelforge/proxy`, {
  headers: { "Content-Type": "application/json" },
  data: { method: "GET", url: UPSTREAM_URL },
});
check("代理拒绝无令牌请求", unauthorized.status() === 403, String(unauthorized.status()));

// 3. 预览 URL 可访问
if (smoke.previewUrl) {
  const resp = await page.request.get(smoke.previewUrl);
  check("预览页面 HTTP", resp.status() === 200, String(resp.status()));
}

// 4. 抠图验证：灰底 (211,211,211) + 中心红块 → 四角 alpha=0、中心 alpha=255、颜色保留
const cutout = await page.evaluate(async () => {
  const wr = await import("/src/utils/webRuntime.ts");
  const c = document.createElement("canvas");
  c.width = 100;
  c.height = 100;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "rgb(211,211,211)";
  ctx.fillRect(0, 0, 100, 100);
  ctx.fillStyle = "rgb(255,0,0)";
  // 主体面积足够大，避免非绿底触发 60% 的过抠保护。
  ctx.fillRect(15, 15, 70, 70);
  async function cutoutPixels() {
    const b64 = c.toDataURL("image/png").split(",")[1];
    const { dataB64 } = await wr.webCutoutImage(b64, 40);
    const img = new Image();
    img.src = "data:image/png;base64," + dataB64;
    await img.decode();
    ctx.clearRect(0, 0, 100, 100);
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, 100, 100).data;
  }
  const gray = await cutoutPixels();

  ctx.fillStyle = "#00ff00";
  ctx.fillRect(0, 0, 100, 100);
  ctx.fillStyle = "#191919";
  ctx.fillRect(15, 15, 70, 70);
  // 手臂与衣服形成的闭合缝隙无法从外边界触达。
  ctx.fillStyle = "#00f400";
  ctx.fillRect(35, 35, 30, 30);
  ctx.fillStyle = "#416837";
  ctx.fillRect(24, 40, 8, 20);
  const green = await cutoutPixels();
  const at = (x, y) => (y * 100 + x) * 4;
  return {
    corner: gray[3],
    center: gray[at(50, 50) + 3],
    red: gray[at(50, 50)],
    gap: green[at(50, 50) + 3],
    clothing: green[at(28, 50) + 3],
  };
});
check("抠图四角透明", cutout.corner === 0, `alpha=${cutout.corner}`);
check("抠图中心保留", cutout.center === 255, `alpha=${cutout.center}`);
check("抠图主体颜色保留", cutout.red > 200, `red=${cutout.red}`);
check("封闭缝隙绿幕透明", cutout.gap === 0, `alpha=${cutout.gap}`);
check("绿色衣料保留不透明", cutout.clothing === 255, `alpha=${cutout.clothing}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
await browser.close();
await new Promise((resolve) => upstream.close(resolve));
process.exit(failed ? 1 : 0);
