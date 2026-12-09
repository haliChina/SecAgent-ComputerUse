// Windows 冒烟：用插件的真实客户端（../../driver/capture-sidecar.mjs）驱动真实 exe。
// 在 CI 的 windows-latest 上由 .github/workflows/native-capture.yml 调用。
//
// 退出码：0 全过；1 握手失败；2 捕获失败（runner 无桌面导致 BitBlt 失败等）；
//        3 主载荷不是 PNG。截图写入输出目录并随产物上传，供人工核验画面。
import fs from "node:fs";
import path from "node:path";
import { createCaptureSidecar } from "../../driver/capture-sidecar.mjs";

const [exe, outDir = "."] = process.argv.slice(2);
if (!exe) {
  console.error("用法：node smoke.mjs <secagent-capture.exe 路径> [输出目录]");
  process.exit(64);
}
if (process.platform !== "win32") {
  console.error("冒烟仅 Windows 可运行");
  process.exit(64);
}
fs.mkdirSync(outDir, { recursive: true });

const sidecar = createCaptureSidecar({
  exePath: path.resolve(exe),
  platform: "win32",
  timeoutMs: 20_000,
  log: (m) => console.log("   [sidecar]", m)
});

const timed = async (label, fn) => {
  const t = performance.now();
  const r = await fn();
  console.log(`${label}：${(performance.now() - t).toFixed(0)}ms`);
  return r;
};

const ping = await sidecar.ping();
console.log("ping →", JSON.stringify(ping));
if (!ping.ok) {
  sidecar.close();
  process.exit(1);
}

const cap = await timed("capture（长边 1568 + 640 观察帧）", () =>
  sidecar.capture({ maxSide: 1568, frame: { maxSide: 640, quality: 70, format: "png" } })
);
if (!cap.ok) {
  console.log("capture 失败 →", JSON.stringify(cap));
  sidecar.close();
  process.exit(2);
}
console.log(
  `  主图 ${cap.width}x${cap.height}（物理 ${cap.physicalWidth}x${cap.physicalHeight}，scale=${cap.scale}，原点 ${cap.origin.x},${cap.origin.y}）PNG ${cap.png.length} B`
);
if (cap.frame) console.log(`  观察帧 ${cap.frame.width}x${cap.frame.height} ${cap.frame.format} ${cap.frame.bytes.length} B`);
if (cap.png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
  console.log("  ✗ 主载荷不是 PNG");
  sidecar.close();
  process.exit(3);
}
fs.writeFileSync(path.join(outDir, "smoke-capture.png"), cap.png);
if (cap.frame) fs.writeFileSync(path.join(outDir, "smoke-frame.png"), cap.frame.bytes);

// 原始像素统计：判断画面不是纯色/全黑（runner 无桌面时的典型症状）
const raw = await timed("capture（raw RGB，长边 640）", () => sidecar.capture({ maxSide: 640, raw: true }));
if (raw.ok && raw.rgb) {
  const colors = new Set();
  let sum = 0;
  const sampled = Math.floor(raw.rgb.length / 3 / 97);
  for (let p = 0; p < raw.rgb.length / 3; p += 97) {
    const i = p * 3;
    colors.add((raw.rgb[i] << 16) | (raw.rgb[i + 1] << 8) | raw.rgb[i + 2]);
    sum += raw.rgb[i] + raw.rgb[i + 1] + raw.rgb[i + 2];
  }
  console.log(`  RGB ${raw.width}x${raw.height}，抽样 ${sampled} 像素：${colors.size} 种颜色，平均亮度 ${(sum / sampled / 3 / 255).toFixed(3)}`);
  if (colors.size < 4) console.log("  ⚠ 画面几乎单色——runner 可能没有桌面（不代表用户实机）");
} else {
  console.log("  raw 捕获失败 →", JSON.stringify(raw));
}

for (let i = 1; i <= 3; i++) {
  await timed(`capture #${i}（长边 1568）`, () => sidecar.capture({ maxSide: 1568 }));
}
console.log("status →", JSON.stringify(sidecar.status().stats));
sidecar.close();
process.exit(0);
