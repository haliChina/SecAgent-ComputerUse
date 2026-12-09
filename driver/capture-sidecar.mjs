// 原生截图 sidecar 客户端（0.10.0）——驱动 native/capture/secagent-capture.exe。
//
// 为什么要它：旧截图链路在 Electron 主进程里用 JS 逐像素做 BGRA 交换 + 盒式降采样
// + CRC32，1440p 下一张截图同步占用主进程数百毫秒（插件是 in-process 加载的，
// 这段时间宿主整个卡住）。sidecar 把「捕获 + 降采样 + 编码」整体移到独立 Rust
// 进程：主进程只等一个 Promise，像素活一个字节都不经过 JS。
//
// 纪律（与 koffi 懒防御同源）：
//   sidecar 是加速通道不是功能单点——启动失败 / 崩溃 / 超时 / 协议错一律返回
//   {ok:false} 并按原因熔断，驱动自动回退旧 JS 链路；绝不因它让截图工具失败。
//
// 协议（与 native/capture/src/protocol.rs 对应）：
//   请求  stdin：JSON 行（含 inLen）+ 可选二进制输入
//   响应  stdout：[u32 LE 头长][头 JSON][u32 LE 载荷数]{[u32 LE 长度][字节]}*

import { spawn as nodeSpawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** 插件根下的 sidecar 可执行文件（由 scripts/fetch-sidecar.mjs 从 CI 产物取回）。 */
export const DEFAULT_SIDECAR_PATH = path.join(here, "..", "native", "bin", "secagent-capture.exe");

/** 各类失败的熔断时长。 */
const COOLDOWN = Object.freeze({
  ENOENT: Infinity, // 二进制未随包分发/被杀软删除：进程生命周期内不再重试
  CRASH: 60_000,    // 崩溃或超时：冷却一分钟后再给机会
  CRASH_LOOP: 600_000, // 十分钟内连崩 3 次：熔断升级到十分钟
  PROTOCOL: 300_000 // 输出不是合法帧（版本不匹配/损坏）：五分钟
});

const u32 = (buf, at) => buf.readUInt32LE(at);

/**
 * @param {object} [opts]
 * @param {string} [opts.exePath] 缺省=插件 native/bin/secagent-capture.exe
 * @param {Function} [opts.spawnImpl] 注入 spawn（测试用）
 * @param {string} [opts.platform] 缺省 process.platform（非 win32 永不启动）
 * @param {number} [opts.timeoutMs=6000] 单次调用超时
 * @param {Function} [opts.log]
 * @param {() => number} [opts.now] 可注入时钟（测试熔断）
 */
export function createCaptureSidecar({
  exePath = DEFAULT_SIDECAR_PATH,
  spawnImpl = nodeSpawn,
  platform = process.platform,
  timeoutMs = 6000,
  log = () => {},
  now = Date.now
} = {}) {
  let child = null;
  let pending = new Map(); // id → {resolve, timer, cmd}
  let nextId = 1;
  let buf = Buffer.alloc(0);
  let permanent = false;
  let disabledUntil = 0;
  let reason = "";
  let stderrTail = "";
  let crashTimes = []; // 最近带请求崩溃的时间戳（熔断升级用）
  let stats = { spawns: 0, calls: 0, fallbacks: 0 };

  const unavailable = (code) => ({ ok: false, code, error: reason || "sidecar 不可用" });

  function disable(ms, why) {
    reason = why;
    if (ms === Infinity) permanent = true;
    else disabledUntil = now() + ms;
    log(`capture-sidecar 熔断${ms === Infinity ? "（永久）" : ` ${Math.round(ms / 1000)}s`}：${why}`);
  }

  function failAllPending(code, message) {
    for (const [, w] of pending) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, code, error: message });
    }
    pending.clear();
  }

  function killChild() {
    const c = child;
    child = null;
    if (!c) return;
    try { c.stdin?.end(); } catch { /* ignore */ }
    try { c.kill(); } catch { /* ignore */ }
  }

  /** 带请求时崩溃才算崩溃；sidecar 空闲 3 分钟自退是正常退出，不熔断。 */
  function onExit(from, code, signal) {
    if (child !== from) return; // 已被替换/已杀的旧进程：退出事件与当前状态无关
    child = null;
    buf = Buffer.alloc(0);
    const hadPending = pending.size > 0;
    if (hadPending) {
      const t = now();
      crashTimes = crashTimes.filter((x) => t - x < COOLDOWN.CRASH_LOOP);
      crashTimes.push(t);
      const loop = crashTimes.length >= 3;
      disable(loop ? COOLDOWN.CRASH_LOOP : COOLDOWN.CRASH, `sidecar 异常退出（code=${code} signal=${signal ?? "none"}）${loop ? "，短时间内反复崩溃" : ""}`);
      stats.fallbacks++;
    }
    failAllPending("EXIT", reason || "sidecar 已退出");
  }

  function onSpawnError(from, e) {
    if (child !== from) return;
    child = null;
    const isMissing = e?.code === "ENOENT";
    disable(isMissing ? COOLDOWN.ENOENT : COOLDOWN.CRASH, isMissing ? `sidecar 可执行文件不存在：${exePath}` : `sidecar 启动失败：${e?.message || e}`);
    failAllPending(isMissing ? "ENOENT" : "SPAWN_FAIL", reason);
  }

  /** 解析 stdout 帧流；任何结构错误都视为协议错（熔断，不尝试续读）。 */
  function onData(from, chunk) {
    if (child !== from) return; // 旧进程的残留输出不进当前帧流
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    try {
      for (;;) {
        if (buf.length < 4) return;
        const hdrLen = u32(buf, 0);
        if (hdrLen > 1 << 20) throw new Error(`响应头过长：${hdrLen}`);
        if (buf.length < 4 + hdrLen + 4) return;
        const header = JSON.parse(buf.subarray(4, 4 + hdrLen).toString("utf8"));
        let p = 4 + hdrLen;
        const count = u32(buf, p);
        p += 4;
        if (count > 16) throw new Error(`载荷数异常：${count}`);
        const buffers = [];
        for (let i = 0; i < count; i++) {
          if (buf.length < p + 4) return;
          const len = u32(buf, p);
          p += 4;
          if (buf.length < p + len) return;
          buffers.push(Buffer.from(buf.subarray(p, p + len)));
          p += len;
        }
        buf = buf.subarray(p);
        if (typeof header?.id !== "number") throw new Error("响应头缺少 id");
        const waiter = pending.get(header.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          pending.delete(header.id);
          waiter.resolve({ ...header, buffers });
        }
      }
    } catch (e) {
      disable(COOLDOWN.PROTOCOL, `sidecar 协议错误：${e?.message || e}`);
      killChild();
      failAllPending("PROTOCOL", reason);
    }
  }

  function ensureChild() {
    if (permanent || now() < disabledUntil) return null;
    if (platform !== "win32") {
      disable(Infinity, "非 Windows 平台");
      return null;
    }
    if (child) return child;
    try {
      child = spawnImpl(exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      disable(COOLDOWN.CRASH, `sidecar 启动异常：${e?.message || e}`);
      child = null;
      return null;
    }
    stats.spawns++;
    const c = child;
    c.stdout.on("data", (chunk) => onData(c, chunk));
    c.stderr.on("data", (d) => { if (child === c) stderrTail = (stderrTail + String(d)).slice(-2000); });
    c.on("error", (e) => onSpawnError(c, e));
    c.on("exit", (code, signal) => onExit(c, code, signal));
    return child;
  }

  function request(cmd, params = {}, input = null) {
    stats.calls++;
    return new Promise((resolve) => {
      const c = ensureChild();
      if (!c) {
        stats.fallbacks++;
        return resolve(unavailable(permanent ? "UNAVAILABLE" : "COOLDOWN"));
      }
      const id = nextId++;
      const line = `${JSON.stringify({ id, cmd, inLen: input ? input.length : 0, ...params })}\n`;
      const timer = setTimeout(() => {
        pending.delete(id);
        killChild();
        disable(COOLDOWN.CRASH, `调用超时（${cmd} > ${timeoutMs}ms）`);
        stats.fallbacks++;
        resolve({ ok: false, code: "TIMEOUT", error: `sidecar 响应超时：${cmd}` });
      }, timeoutMs);
      pending.set(id, { resolve, timer, cmd });
      try {
        c.stdin.write(line);
        if (input) c.stdin.write(input);
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        stats.fallbacks++;
        resolve({ ok: false, code: "WRITE_FAIL", error: `写入 sidecar 失败：${e?.message || e}` });
      }
    });
  }

  /** 轻量握手：版本 + 平台（doctor 用）。 */
  async function ping() {
    const r = await request("ping");
    return r.ok ? { ok: true, version: r.version, platform: r.platform } : r;
  }

  /**
   * 截图：一次捕获同时产出模型截图与可选观察窗小帧。
   * raw=true 时主载荷为未编码的 RGB 像素（诊断/像素统计用），否则为 PNG。
   * @param {{display?:number|null, maxSide?:number, frame?:{maxSide?:number,quality?:number,format?:"png"|"jpeg"}|null, pngFast?:boolean, raw?:boolean}} args
   * @returns {Promise<{ok:true, png?:Buffer, rgb?:Buffer, width:number, height:number, physicalWidth:number, physicalHeight:number, scale:number, origin:{x:number,y:number}, frame?:{bytes:Buffer,width:number,height:number,format:string}}|{ok:false,code:string,error:string}>}
   */
  async function capture({ display = null, maxSide = 0, frame = null, pngFast = false, raw = false } = {}) {
    const r = await request("capture", { display, maxSide, frame, pngFast, raw });
    if (r.ok !== true) return { ok: false, code: r.code || "CAPTURE_FAIL", error: r.error || "sidecar capture 失败" };
    const meta = Array.isArray(r.payloads) ? r.payloads : [];
    const [png, frameBytes] = Array.isArray(r.buffers) ? r.buffers : [];
    if (!png || !meta[0]) {
      disable(COOLDOWN.PROTOCOL, "capture 响应缺少主载荷");
      return { ok: false, code: "PROTOCOL", error: reason };
    }
    if (meta[0].format === "rgb" && !raw) {
      disable(COOLDOWN.PROTOCOL, "capture 未要求 raw 却返回 RGB 载荷");
      return { ok: false, code: "PROTOCOL", error: reason };
    }
    const out = {
      ok: true,
      ...(meta[0].format === "rgb" ? { rgb: png } : { png }),
      width: r.width,
      height: r.height,
      physicalWidth: r.physicalWidth,
      physicalHeight: r.physicalHeight,
      scale: r.scale,
      origin: { x: r.origin?.x || 0, y: r.origin?.y || 0 }
    };
    if (frameBytes && meta[1]) {
      out.frame = { bytes: frameBytes, width: meta[1].width, height: meta[1].height, format: meta[1].format };
    }
    return out;
  }

  /** 纯编码（原始像素 → PNG/JPEG），供 inspect 标注图等已有像素的场景复用。 */
  async function encode({ width, height, format = "png", quality = 80, inputFormat = "bgra", data }) {
    const r = await request("encode", { width, height, format, quality, inputFormat }, data);
    if (r.ok !== true) return { ok: false, code: r.code || "ENCODE_FAIL", error: r.error || "sidecar encode 失败" };
    const bytes = r.buffers?.[0];
    if (!bytes) return { ok: false, code: "PROTOCOL", error: "encode 响应缺少载荷" };
    return { ok: true, bytes };
  }

  function available() {
    return !permanent && now() >= disabledUntil && platform === "win32";
  }

  return {
    kind: "sidecar",
    exePath,
    ping,
    capture,
    encode,
    available,
    status: () => ({
      available: available(),
      permanent,
      disabledForMs: Math.max(0, disabledUntil - now()),
      running: !!child,
      reason,
      stderrTail,
      stats: { ...stats }
    }),
    close() {
      killChild();
      failAllPending("CLOSED", "sidecar 已关闭");
    }
  };
}
