// 驱动 × sidecar 集成：screenshot 优先走原生 sidecar，任何失败回退旧 JS 链路。
import { test } from "node:test";
import assert from "node:assert/strict";
import { WindowsDriver } from "../driver/win-driver.mjs";
import { decodePng } from "./decode-png.mjs";

// 最小 fake native（只覆盖 JS 回退链路 #capture 用到的调用）
function makeFakeNative({ w = 400, h = 200, origin = { x: 0, y: 0 } } = {}) {
  const calls = [];
  const rec = (name) => calls.push(name);
  const metricMap = { 76: origin.x, 77: origin.y, 78: w, 79: h };
  return {
    calls,
    supportsThreadDpi: false,
    dpiV2Handle: () => "V2",
    setThreadDpi: () => "OLD",
    metrics: (i) => metricMap[i],
    getDC: () => { rec("getDC"); return "screenDC"; },
    releaseDC: () => rec("releaseDC"),
    createMemDC: () => { rec("createMemDC"); return "memDC"; },
    deleteDC: () => rec("deleteDC"),
    createBitmap: () => { rec("createBitmap"); return "bmp"; },
    selectObject: () => "oldBmp",
    bitBlt: () => { rec("bitBlt"); return true; },
    deleteObject: () => rec("deleteObject"),
    allocBitmapInfo: () => "bi",
    getDIBits: (_dc, _bmp, lines, bits) => {
      rec("getDIBits");
      for (let p = 0; p < w * h; p++) {
        bits[p * 4] = 10; bits[p * 4 + 1] = 20; bits[p * 4 + 2] = 30; bits[p * 4 + 3] = 255;
      }
      return lines;
    }
  };
}

const okSidecar = (over = {}) => {
  const calls = [];
  return {
    calls,
    kind: "sidecar",
    available: () => true,
    capture: async (args) => {
      calls.push(args);
      return {
        ok: true,
        png: Buffer.from("FAKE-PNG"),
        width: 200, height: 100,
        physicalWidth: 400, physicalHeight: 200,
        scale: 0.5,
        origin: { x: -100, y: 0 },
        frame: { bytes: Buffer.from("FRAME"), width: 640, height: 360, format: "png" },
        ...over
      };
    }
  };
};

test("sidecar 成功：用其 PNG 与几何，推观察帧，不触发 koffi 捕获", async () => {
  const native = makeFakeNative();
  const sidecar = okSidecar();
  const frames = [];
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: sidecar, hostFrame: (b64, meta) => frames.push([b64, meta]) });

  const [shot, note] = await driver.screenshot();
  assert.equal(shot.type, "image");
  assert.equal(shot.mimeType, "image/png");
  assert.equal(shot.data, Buffer.from("FAKE-PNG").toString("base64"));
  assert.equal(shot.name, "screen.png");
  assert.equal(shot.width, 200);
  assert.equal(shot.height, 100);
  // 坐标契约文本与 JS 链路完全一致
  assert.match(note.text, /截图（模型所见）200x100/);
  assert.match(note.text, /物理分辨率 400x200/);
  assert.match(note.text, /scale=0\.5000/);
  assert.match(note.text, /虚拟屏原点 -100,0/);
  assert.equal(driver.scale, 0.5);
  assert.deepEqual(driver.origin, { x: -100, y: 0 });
  assert.equal(driver.lastCapture.via, "sidecar");
  // 观察帧：小图单独推送
  assert.equal(frames.length, 1);
  assert.equal(frames[0][0], Buffer.from("FRAME").toString("base64"));
  assert.deepEqual(frames[0][1], { width: 640, height: 360 });
  // 参数：长边上限透传、默认压缩档、观察帧规格
  assert.deepEqual(sidecar.calls[0], { display: null, maxSide: 200, frame: { maxSide: 640, quality: 70, format: "png" }, pngFast: false });
  // koffi 捕获链路一次都不该被调用
  assert.equal(native.calls.includes("bitBlt"), false);
  assert.equal(native.calls.includes("getDIBits"), false);
});

test("scale 由 JS 公式重算：不信任 sidecar 上报的系数", async () => {
  const driver = new WindowsDriver({ native: makeFakeNative(), maxSidePixels: 200, captureSidecar: okSidecar({ scale: 0.9 }) });
  await driver.screenshot();
  assert.equal(driver.scale, 0.5, "400→200 的系数是 0.5，sidecar 报 0.9 也不采信");
});

test("display 参数透传给 sidecar", async () => {
  const sidecar = okSidecar();
  const driver = new WindowsDriver({ native: makeFakeNative(), maxSidePixels: 200, captureSidecar: sidecar });
  await driver.screenshot(2);
  assert.equal(driver.lastCapture.via, "sidecar");
  assert.equal(sidecar.calls[0].display, 2);
});

test("sidecar 返回失败 → 回退 JS 链路，记录原因", async () => {
  const native = makeFakeNative();
  const sidecar = { kind: "sidecar", available: () => true, capture: async () => ({ ok: false, code: "CRASH", error: "boom" }) };
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: sidecar });
  const [shot, note] = await driver.screenshot();
  assert.equal(shot.width, 200);
  const decoded = decodePng(Buffer.from(shot.data, "base64"));
  assert.equal(decoded.width, 200);
  assert.equal(decoded.height, 100);
  assert.equal(decoded.rgba[0], 30, "回退链路 BGRA→RGBA：R=30");
  assert.equal(native.calls.includes("bitBlt"), true);
  assert.equal(driver.lastCapture.via, "js");
  assert.equal(driver.lastCapture.sidecarError, "boom");
  assert.match(note.text, /scale=0\.5000/);
});

test("sidecar 抛异常 → 回退 JS 链路", async () => {
  const native = makeFakeNative();
  const sidecar = { kind: "sidecar", available: () => true, capture: async () => { throw new Error("spawn exploded"); } };
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: sidecar });
  const [shot] = await driver.screenshot();
  assert.equal(shot.width, 200);
  assert.equal(native.calls.includes("getDIBits"), true);
  assert.equal(driver.lastCapture.via, "js");
  assert.match(driver.lastCapture.sidecarError, /spawn exploded/);
});

test("尺寸契约不符 → 回退 JS 链路（防止点击系统性偏移）", async () => {
  const native = makeFakeNative();
  const sidecar = okSidecar({ width: 999, height: 999 });
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: sidecar });
  const [shot] = await driver.screenshot();
  assert.equal(shot.width, 200, "回退后仍是正确缩放尺寸");
  assert.equal(driver.lastCapture.via, "js");
  assert.match(driver.lastCapture.sidecarError, /尺寸契约不符/);
});

test("available()=false → 不调用 sidecar，直接 JS 链路", async () => {
  const native = makeFakeNative();
  let captureCalls = 0;
  const sidecar = { kind: "sidecar", available: () => false, capture: async () => { captureCalls++; return { ok: true }; } };
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: sidecar });
  await driver.screenshot();
  assert.equal(captureCalls, 0);
  assert.equal(native.calls.includes("bitBlt"), true);
});

test("captureSidecar=null（非 Windows 默认）→ 行为与旧版完全一致", async () => {
  const native = makeFakeNative();
  const driver = new WindowsDriver({ native, maxSidePixels: 200, captureSidecar: null });
  const [shot, note] = await driver.screenshot();
  assert.equal(shot.width, 200);
  assert.match(note.text, /scale=0\.5000/);
  assert.equal(driver.lastCapture.via, "js");
  assert.equal(driver.lastCapture.sidecarError, undefined, "未尝试 sidecar 时不该有错误记录");
});

test("hostFrame 未注入 → 不向 sidecar 索要观察帧", async () => {
  const sidecar = okSidecar();
  const driver = new WindowsDriver({ native: makeFakeNative(), maxSidePixels: 0, captureSidecar: sidecar });
  await driver.screenshot();
  assert.equal(sidecar.calls[0].frame, null);
});
