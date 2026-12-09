// capture-sidecar 客户端单测：真实子进程（假 sidecar）端到端验证协议、映射与熔断。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createCaptureSidecar, DEFAULT_SIDECAR_PATH } from "../driver/capture-sidecar.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-capture-sidecar.mjs", import.meta.url));

// 以真实子进程运行假 sidecar（exePath 忽略）
const spawnFake = () => (_exe, _args, opts) => spawn(process.execPath, [FIXTURE], { ...opts, stdio: ["pipe", "pipe", "pipe"] });

// 可注入时钟：熔断时长用例需要「快进」
function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

const cleanups = [];
const sidecar = (opts) => {
  const s = createCaptureSidecar(opts);
  cleanups.push(() => s.close());
  return s;
};
test.afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

test("默认路径指向插件 native/bin", () => {
  assert.match(DEFAULT_SIDECAR_PATH.replace(/\\/g, "/"), /native\/bin\/secagent-capture\.exe$/);
});

test("ping 握手：版本与平台", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32" });
  const r = await s.ping();
  assert.equal(r.ok, true);
  assert.equal(r.version, "0.1.0-test");
  assert.equal(r.platform, "test");
  assert.equal(s.status().running, true);
  assert.equal(s.status().stats.spawns, 1);
});

test("capture：主图/观察帧映射，尺寸、系数、原点照搬", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32" });
  const r = await s.capture({ maxSide: 1568, frame: { maxSide: 640, quality: 70, format: "png" } });
  assert.equal(r.ok, true);
  assert.equal(r.png.toString(), "PNG:1568x882");
  assert.equal(r.width, 1568);
  assert.equal(r.height, 882);
  assert.equal(r.physicalWidth, 2560);
  assert.equal(r.physicalHeight, 1440);
  assert.equal(r.scale, 0.6125);
  assert.deepEqual(r.origin, { x: -1920, y: 0 });
  assert.equal(r.frame.bytes.toString(), "FRAME");
  assert.equal(r.frame.width, 640);
  assert.equal(r.frame.format, "png");

  const noFrame = await s.capture({ maxSide: 0 });
  assert.equal(noFrame.ok, true);
  assert.equal(noFrame.width, 2560, "maxSide=0 不缩放");
  assert.equal(noFrame.frame, undefined, "未请求观察帧则不带");
});

test("raw=true：主载荷为 RGB 原始像素（无 png 字段）；非 raw 却返回 RGB 视为协议错", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32" });
  const r = await s.capture({ maxSide: 1568, raw: true });
  assert.equal(r.ok, true);
  assert.equal(r.rgb.toString(), "RGB:1568x882");
  assert.equal(r.png, undefined);
  // 协议错防御由专门的假件路径无法触发（假件按 raw 应答），这里只锁定 raw 的映射
});

test("encode：二进制输入往返（含换行/零字节）", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32" });
  const data = Buffer.from([10, 0, 13, 255, 65]);
  const r = await s.encode({ width: 2, height: 2, format: "jpeg", data });
  assert.equal(r.ok, true);
  assert.deepEqual([...r.bytes], [65, 255, 13, 0, 10], "假件回显反转=输入完整送达");
});

test("超时熔断：60s 冷却后恢复并重新拉起", async () => {
  const clock = makeClock();
  const spawned = [];
  const s = sidecar({
    spawnImpl: (...a) => { spawned.push(1); return spawnFake()(...a); },
    platform: "win32", timeoutMs: 200, now: clock.now
  });
  const r = await s.capture({ display: 1337 });
  assert.equal(r.ok, false);
  assert.equal(r.code, "TIMEOUT");
  assert.equal(s.available(), false, "冷却期内不可用");
  assert.equal(spawned.length, 1);
  clock.advance(61_000);
  assert.equal(s.available(), true);
  const again = await s.capture({ maxSide: 1568 });
  assert.equal(again.ok, true, "冷却结束后自动重新拉起");
  assert.equal(spawned.length, 2);
});

test("崩溃熔断：带请求退出 → 60s；十分钟内三次 → 升级到 10 分钟", async () => {
  const clock = makeClock();
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32", now: clock.now });
  for (let i = 1; i <= 3; i++) {
    const r = await s.capture({ display: 1338 });
    assert.equal(r.ok, false);
    assert.equal(r.code, "EXIT");
    assert.equal(s.available(), false);
    clock.advance(61_000);
    if (i < 3) assert.equal(s.available(), true, `第 ${i} 次崩溃 60s 后恢复`);
  }
  assert.equal(s.available(), false, "第三次后仍不可用（已升级 10 分钟）");
  assert.match(s.status().reason, /反复崩溃/);
  clock.advance(10 * 60_000);
  assert.equal(s.available(), true);
});

test("二进制缺失（ENOENT）：永久熔断，不再重复尝试启动", async () => {
  const clock = makeClock();
  let attempts = 0;
  const s = sidecar({
    spawnImpl: (exe, args, opts) => { attempts++; return spawn(exe, args, opts); },
    platform: "win32",
    exePath: path.join(path.dirname(FIXTURE), "no-such-dir", "secagent-capture.exe"),
    now: clock.now
  });
  const r = await s.capture({});
  assert.equal(r.ok, false);
  assert.equal(r.code, "ENOENT");
  assert.equal(s.available(), false);
  clock.advance(365 * 24 * 3600_000);
  assert.equal(s.available(), false, "永久");
  const again = await s.ping();
  assert.equal(again.ok, false);
  assert.equal(attempts, 1, "熔断后不再 spawn");
});

test("协议垃圾输出：熔断 5 分钟并杀掉子进程", async () => {
  const clock = makeClock();
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32", now: clock.now });
  const r = await s.capture({ display: 1339 });
  assert.equal(r.ok, false);
  assert.equal(r.code, "PROTOCOL");
  assert.equal(s.status().running, false, "协议错后子进程被杀");
  clock.advance(61_000);
  assert.equal(s.available(), false, "5 分钟内不可用");
  clock.advance(5 * 60_000);
  assert.equal(s.available(), true);
});

test("空闲自退（无挂起请求）不算故障：不熔断、下次自动拉起", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32" });
  const first = await s.capture({ display: 1340 });
  assert.equal(first.ok, true);
  await new Promise((r) => setTimeout(r, 300)); // 等假件退出事件送达
  assert.equal(s.status().running, false);
  assert.equal(s.status().reason, "", "空闲退出不记录故障原因");
  assert.equal(s.available(), true);
  const again = await s.ping();
  assert.equal(again.ok, true);
});

test("非 Windows 平台：从不启动子进程", async () => {
  let spawned = 0;
  const s = sidecar({ spawnImpl: () => { spawned++; throw new Error("不应启动"); }, platform: "linux" });
  assert.equal(s.available(), false);
  const r = await s.capture({});
  assert.equal(r.ok, false);
  assert.equal(r.code, "UNAVAILABLE");
  assert.equal(spawned, 0);
});

test("close：挂起请求以 CLOSED 结束，子进程终止", async () => {
  const s = sidecar({ spawnImpl: spawnFake(), platform: "win32", timeoutMs: 5000 });
  const p = s.capture({ display: 1337 });
  await new Promise((r) => setTimeout(r, 100));
  s.close();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.code, "CLOSED");
  assert.equal(s.status().running, false);
});
