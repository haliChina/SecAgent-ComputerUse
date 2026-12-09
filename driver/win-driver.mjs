// Windows GUI 驱动：屏幕截图 + 元素侦察 + 鼠标 + 键盘。
//
// 架构：driver 只负责“编排”，真正的系统调用收敛到 native 原语层。
//   - 生产：createKoffiNative() 经 koffi FFI 调 user32/gdi32（文件底部）。
//   - 测试：注入 fake native / uiaRunner / fetchImpl，即可在非 Windows 验证全部逻辑。
//
// 坐标约定（对外契约，唯一一套）：
//   - 模型看到的截图可能被缩放（长边上限 maxSidePixels），因此所有工具的 x,y
//     一律是“相对截图左上角、单位与模型看到的截图像素一致”的 display 坐标；
//   - 内部一律换算回物理绝对坐标（display / scale + 虚拟原点）再调系统 API；
//   - inspect 列出的元素 bbox 同样是 display 坐标，按 elementId 点击时直接用
//     内部保存的绝对中心点，模型全程不接触物理坐标。
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { encodePNG } from "./png.mjs";
import { createCaptureSidecar } from "./capture-sidecar.mjs";
import { computeScale, scaledSize, scaleImage } from "./scale.mjs";
import { parseChord, isModifier } from "./keycodes.mjs";
import { actViaUia } from "./uia-inspect.mjs";
import { inspectViaUia } from "./uia-inspect.mjs";
import { elementToPhysical, withinVirtualScreen } from "./ext-coords.mjs";
import { buildElementMap, describeElements, findElement, toDisplayMap, DEFAULT_CAP } from "./element-map.mjs";
import { parseWithOmniParser } from "./omniparser.mjs";
import { drawSom } from "./draw-som.mjs";

// ---- Win32 常量 ----
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;
const SRCCOPY = 0x00cc0020;
const DIB_RGB_COLORS = 0;

const MOUSEEVENTF = {
  leftDown: 0x0002, leftUp: 0x0004,
  rightDown: 0x0008, rightUp: 0x0010,
  middleDown: 0x0020, middleUp: 0x0040,
  wheel: 0x0800
};
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const WHEEL_DELTA = 120;

const EXTENDED_VKS = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
  0x2d, 0x2e, 0x90, 0x2c, 0xa3, 0xa5, 0x6f,
  // 左/右 Win 键与 Apps 键按 Win32 规范也是扩展键，win+d / win+e 不带标志会不生效
  0x5b, 0x5c, 0x5d
]);

const BUTTONS = {
  left: { down: MOUSEEVENTF.leftDown, up: MOUSEEVENTF.leftUp },
  right: { down: MOUSEEVENTF.rightDown, up: MOUSEEVENTF.rightUp },
  middle: { down: MOUSEEVENTF.middleDown, up: MOUSEEVENTF.middleUp }
};

function toImageContent(pngBuffer, name, width, height) {
  return {
    type: "image",
    data: pngBuffer.toString("base64"),
    mimeType: "image/png",
    name, width, height
  };
}

/**
 * 各类发光标记的默认时长（毫秒）。宿主通道经 opts.ms 下发、koffi 兜底通道
 * 直接用该值销毁窗口；调用方 extra.ms 优先，设置项 flashDurationMs（>0）次之。
 * 0.8.3：整体放长约一倍——旧默认肉眼来不及循迹（用户反馈「太短」）。
 */
export const FLASH_MS = {
  click: 1000,  // 点击/拖拽终点（红环）
  type: 1100,   // 输入胶囊（蓝）
  focus: 1200,  // 聚焦窗口中心（琥珀环）
  scroll: 900,  // 滚动方向箭头（紫）
  chord: 1500,  // 组合键键帽（含文本，需留阅读时间）
  move: 700     // 移动路径小环（高频动作，最轻量）
};

export class WindowsDriver {
  /**
   * @param {object} opts
   * @param {ReturnType<typeof createKoffiNative>} [opts.native]
   * @param {Function} [opts.uiaRunner] 注入的 UIA PowerShell runner（测试用）
   * @param {string} [opts.omniEndpoint] OmniParser 服务地址（固定值，无 configProvider 时用）
   * @param {Function} [opts.fetchImpl] 注入 fetch（测试用）
   * @param {number} [opts.maxElements] 元素地图最多列出的数量
   * @param {number} [opts.minElements=3] auto 模式下 UIA 少于该数则尝试 OmniParser
   * @param {number} [opts.uiaTimeoutMs=15000] UIA 查询超时
   * @param {boolean} [opts.clickableOnly=true] OmniParser 是否只保留可点元素
   * @param {number} [opts.maxSidePixels=0] 截图长边上限（0 = 不缩放），模型可见坐标空间
   * @param {() => object} [opts.configProvider] 返回当前合并后设置；提供后每次调用动态读取，优先级高于固定字段
   */
  constructor({
    native, uiaRunner, omniEndpoint, fetchImpl,
    maxElements, minElements = 3,
    uiaTimeoutMs = 15000, clickableOnly = true,
    maxSidePixels = 0,
    configProvider,
    extBridge = null,
    hostFlash = null,
    // 0.7.6（issue #18 问题 3）：/parse 鉴权 token 提供者 + CUDA 探测器（均由
    // main.mjs 注入 manager 的实现；缺省=不鉴权/不拦截，兼容旧宿主与自建服务）。
    omniTokenProvider = null,
    probeCuda = null,
    // 0.8.1：宿主常驻「正在操作电脑」徽标通道（api.agentActivity）。
    // 独立于 actionFlash 开关——徽标是状态指示不是视觉特效。
    hostActivity = null,
    // 0.9.4：宿主观察窗帧通道（api.agentFrame）——screenshot 旁路，静默失败。
    hostFrame = null,
    // 0.10.0：原生截图 sidecar。undefined=按平台取默认（win32 懒加载；其他平台 null）；
    // null=禁用（测试/排障）；对象=注入（测试用假 sidecar）。
    captureSidecar = undefined
  } = {}) {
    this.native = native;
    this.origin = { x: 0, y: 0 };
    this.scale = 1;
    this.uiaRunner = uiaRunner;
    this.omniEndpoint = omniEndpoint;
    this.fetchImpl = fetchImpl;
    this.extBridge = extBridge;
    this.maxElements = maxElements ?? DEFAULT_CAP;
    this.minElements = minElements;
    this.uiaTimeoutMs = uiaTimeoutMs;
    this.clickableOnly = clickableOnly;
    this.maxSidePixels = maxSidePixels;
    this.configProvider = typeof configProvider === "function" ? configProvider : null;
    this.hostFlash = typeof hostFlash === "function" ? hostFlash : null;
    this.omniTokenProvider = typeof omniTokenProvider === "function" ? omniTokenProvider : null;
    this.probeCuda = typeof probeCuda === "function" ? probeCuda : null;
    this.hostActivity = typeof hostActivity === "function" ? hostActivity : null;
    this.hostFrame = typeof hostFrame === "function" ? hostFrame : null;
    this.captureSidecar =
      captureSidecar === undefined
        ? process.platform === "win32"
          ? createCaptureSidecar()
          : null
        : captureSidecar;
    /** 最近一次截图走了哪条链路（doctor/status 可查）：{via:"sidecar"|"js", ms, ...} */
    this.lastCapture = null;
    /** 徽标通道诊断（doctor 可查）。 */
    this.lastActivity = null;
    /** CUDA 探测缓存：null=未探测（或不可探测），true=可用，false=纯 CPU。 */
    this.cudaOk = null;
    /** 最近一次发光标记的诊断（doctor 可查：via/ok/stage）。 */
    this.lastFlash = null;
    this.#lastMap = { elements: [], total: 0, truncated: false, source: "uia" };
    /** 0.8.10 写后作废（借鉴 dsh-cua-pre）：上次 inspect 之后发生过修改类动作（点击/输入/
     * 语义操作等），旧编号↔元素对应关系不再可信——下一个语义动作前强制刷新地图。 */
    this.#mutated = false;
  }

  #lastMap;
  #mutated;

  /** CUDA 门：探测一次并缓存。null=不可探测/未知（不拦截），true/false=探测结果。 */
  async #cudaGate() {
    if (this.cudaOk !== null) return this.cudaOk;
    if (!this.probeCuda) return null;
    try {
      this.cudaOk = await this.probeCuda();
    } catch {
      this.cudaOk = null;
    }
    return this.cudaOk;
  }

  /** 当前生效设置：优先 configProvider，否则回退构造时的固定字段。 */
  #cfg() {
    if (this.configProvider) return this.configProvider();
    return {
      backend: "auto",
      maxElements: this.maxElements,
      minElements: this.minElements,
      clickableOnly: this.clickableOnly,
      uiaTimeoutMs: this.uiaTimeoutMs,
      omniEnabled: !!this.omniEndpoint,
      omniEndpoint: this.omniEndpoint,
      maxSidePixels: this.maxSidePixels,
      defaultScrollSteps: 3
    };
  }

  /** 按设置把物理截图缩放到模型友好尺寸，并记录换算系数。 */
  #prepareImage(capture) {
    const cfg = this.#cfg();
    this.scale = computeScale(capture.width, capture.height, Number(cfg.maxSidePixels) || 0);
    return scaleImage(capture, this.scale);
  }

  /** 几何说明文本：模型据此知道该用哪套坐标系。 */
  #geometryText(image, physical) {
    const s = this.scale;
    const parts = [
      `截图（模型所见）${image.width}x${image.height}`,
      `物理分辨率 ${physical.width}x${physical.height}`
    ];
    if (s !== 1) parts.push(`缩放系数 scale=${s.toFixed(4)}（系统自动换算，不要自己乘除）`);
    if (this.origin.x || this.origin.y)
      parts.push(`虚拟屏原点 ${this.origin.x},${this.origin.y}（多显示器，已归一到截图内）`);
    return `坐标契约：所有 x,y 一律相对本截图左上角 (0,0)，单位与上面这张图一致。${parts.join("；")}。`;
  }

  async #ensureNative() {
    if (!this.native) this.native = createKoffiNative();
    return this.native;
  }

  /**
   * 操作落点发光标记（0.7.3 重做）。双通道：
   * ① 首选宿主 api.flashMarker——宿主用透明 BrowserWindow + 跑马灯 AI 光效
   *   画反馈（跨平台、必然进合成器；computer-use 0.7.1/0.7.2 的原生 koffi
   *   窗口两次实机均不可见——插件 in-process 但仍缺 Windows 侧观测手段，
   *   视觉反馈归位宿主 UI 职责）；
   * ② 兜底 koffi 分层窗口（老宿主），全程 per-monitor aware 线程（物理
   *   坐标一致解释）。
   * 样式（宿主侧）：click/focus=跑马灯光环、type=输入胶囊、chord=键帽
   * 浮标（显示按了什么）、scroll=方向箭头轻提示。全部点击穿透。
   * fire-and-forget：任何失败静默并记入 lastFlash 诊断，绝不影响动作。
   * @param {{x:number,y:number}} abs 物理绝对坐标
   * @param {"click"|"type"|"focus"|"scroll"|"chord"} kind
   * @param {number} [radius]
   * @param {{label?:string,direction?:number,ms?:number}} [extra] chord 键文本 / 滚动方向 / 时长覆盖
   * @returns {Promise<{via:string,ok:boolean,stage?:string,error?:string}>}
   */
  async #flash(abs, kind = "click", radius = 22, extra = null) {
    // 徽标动作名（0.8.13）：用户看徽标即知 Agent 在干什么。随 #flash touch（独立于发光开关）。
    const badgeLabel =
      extra?.badge ? String(extra.badge) :
      kind === "chord" && extra?.label ? `按 ${extra.label}` :
      kind === "click" ? "点击" :
      kind === "type" ? "输入" :
      kind === "scroll" ? "滚动" :
      kind === "focus" ? "切换窗口" :
      "";
    this.touchActivity(true, badgeLabel);
    const cfg = this.#cfg();
    if (cfg.actionFlash === false || (cfg.actionFlash == null && cfg.clickFlash === false))
      return (this.lastFlash = { via: "off", ok: false, reason: "actionFlash/clickFlash=false" });
    // 时长优先级：设置项 flashDurationMs（>0 统一覆盖所有光效）> 调用方 extra.ms > 每类内置默认
    const userMs = Number(cfg.flashDurationMs) || 0;
    const ms = Math.max(150, Math.round(userMs || extra?.ms || FLASH_MS[kind] || 900));
    if (typeof this.hostFlash === "function") {
      try {
        this.hostFlash(Math.round(abs.x), Math.round(abs.y), { kind, radius, ...(extra || {}), ms });
        return (this.lastFlash = { via: "host", ok: true });
      } catch (error) {
        this.lastFlash = { via: "host", ok: false, error: String(error?.message ?? error) };
      }
    }
    try {
      const n = await this.#ensureNative();
      if (typeof n.flashMarker === "function") {
        const r = await this.#withThreadDpi(() =>
          n.flashMarker(Math.round(abs.x), Math.round(abs.y), radius, kind, ms));
        return (this.lastFlash = r ?? { via: "native", ok: false, stage: "no-return" });
      }
    } catch (error) {
      return (this.lastFlash = { via: "native", ok: false, stage: "exception", error: String(error?.message ?? error) });
    }
    return (this.lastFlash = { via: "none", ok: false, reason: "无可用通道（非 Windows 或无 koffi native）" });
  }

  /** 公开落点发光（物理坐标直闪）：focus 等系统级操作成功后由 main.mjs 调用。
   * extra：chord 的 label / scroll 的 direction 等（透传宿主）。 */
  async flashAt(x, y, kind = "focus", radius = 22, extra = null) {
    return await this.#flash({ x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) }, kind, radius, extra);
  }

  /**
   * 0.8.4：按 elementId 执行语义动作（对齐 ZCode act）：invoke（点按）/toggle
   * （勾选）/expand（展开折叠）/select（选项选择）/setValue（输入框直设值）。
   * 直接操作 UIA 元素（不经鼠标/键盘）——后台窗口也有效、无焦点抖动；
   * 元素失效由 PS 侧 RuntimeId 逐元素比对发现（found:false=STALE_STATE），
   * fail-closed 绝不盲操作。
   * @param {object} t
   * @param {number} t.elementId 最近一次 inspect 的编号
   * @param {"invoke"|"toggle"|"expand"|"select"|"setValue"} t.action
   * @param {string} [t.value] setValue 的文本
   */
  async act({ elementId, action, value } = {}) {
    if (elementId == null || typeof action !== "string")
      throw new Error("act 需要 elementId 与 action（invoke/toggle/expand/select/setValue）");
    // 0.8.10 写后作废：上次修改类动作后 UI 可能已变，旧编号不可信——先刷新地图再解析。
    if (this.#mutated) await this.inspect();
    const el = findElement(this.#lastMap.elements, elementId);
    if (!el)
      throw structuredError("STALE_STATE", `元素 #${elementId} 不在当前地图。请重新 inspect 后再 act。`);
    if (!el.runtimeId)
      throw structuredError(
        "ELEMENT_NO_RUNTIME_ID",
        `元素 #${elementId} 无 runtimeId（非 UIA 后端或旧地图）。请重新 inspect（UIA/扩展后端）后再 act。`
      );
    if (action === "setValue" && typeof value !== "string")
      throw new Error("act setValue 需要 value 字符串");
    // 0.8.11 密码框防线（对齐 dsh-computer-use AXSecureTextField 拒绝）：
    // 凭据不该由 agent 代填——密码只属于用户亲手输入。
    if (action === "setValue" && el.isPassword === true)
      throw structuredError(
        "PASSWORD_FIELD_REFUSED",
        `元素 #${elementId} 是密码框（UIA IsPassword），拒绝自动输入。请让用户亲手输入密码；如确属误判（如某些自绘 UI 把普通框标成密码框），可用坐标 type 并自行确认后果。`
      );
    this.touchActivity(); // 语义操作也是「正在操作电脑」
    const res = await actViaUia({
      runner: this.uiaRunner,
      runtimeId: el.runtimeId,
      action,
      value,
      timeout: this.#cfg().uiaTimeoutMs
    });
    // 落点发光：元素中心闪对应色（成功才闪；失败别闪误导）
    if (res?.ok === true) {
      this.#flash({ x: el.cx, y: el.cy }, action === "setValue" ? "type" : "click", 18, { badge: `act·${action}` }).catch(() => { /* 无碍 */ });
    }
    // 写后作废：成功=UI 一定变了；超时=可能已生效（结果未知）——两种都作废旧地图。
    if (res?.ok === true || String(res?.error || "").startsWith("TIMEOUT_MAY_HAVE_APPLIED")) {
      this.#mutated = true;
    }
    return res;
  }

  /** 0.8.1：touch 宿主「正在操作电脑」徽标（active=true 续期；active=false 隐藏）。
   * 0.8.13 label：徽标第二行显示当前动作名（如「点击」「按 Ctrl+C」），用户可循轨迹。
   * mouse/key 动作经 #flash 自动 touch；launch/focus 等非 driver 动作由 main.mjs 手动调用。 */
  touchActivity(active = true, label) {
    if (typeof this.hostActivity !== "function") {
      this.lastActivity = { via: "none", ok: false, reason: "宿主无 api.agentActivity（版本过旧）" };
      return this.lastActivity;
    }
    try {
      this.hostActivity({ active: active === true, ...(typeof label === "string" && label ? { label } : {}) });
      this.lastActivity = { via: "host", ok: true, active: active === true, ...(label ? { label } : {}) };
    } catch (error) {
      this.lastActivity = { via: "host", ok: false, error: String(error?.message ?? error) };
    }
    return this.lastActivity;
  }

  // 线程级 DPI 上下文（PER_MONITOR_AWARE_V2），截图与动作同一上下文、坐标自洽。
  async #withThreadDpi(fn) {
    const n = await this.#ensureNative();
    if (!n.supportsThreadDpi) return await fn();
    const previous = n.setThreadDpi(n.dpiV2Handle());
    try {
      return await fn();
    } finally {
      // 返回 0/NULL 表示 V2 上下文设置失败，线程 DPI 未变，无需恢复
      if (previous) n.setThreadDpi(previous);
    }
  }

  /** 捕获整个虚拟屏幕，返回原始 RGBA（含多显示器）。
   * display 参数：displays() 返回的 index——只截该屏（虚拟屏场景下
   * 聚焦 Agent 工作屏，减少视觉噪音与上下文体积）。 */
  async #capture(display) {
    return await this.#withThreadDpi(async () => {
      const n = this.native;
      let originX = n.metrics(SM_XVIRTUALSCREEN);
      let originY = n.metrics(SM_YVIRTUALSCREEN);
      let width = n.metrics(SM_CXVIRTUALSCREEN);
      let height = n.metrics(SM_CYVIRTUALSCREEN);
      if (display !== undefined) {
        const monitors = n.displays();
        const target = monitors.find((m) => m.index === display);
        if (!target) throw new Error(`没有索引为 ${display} 的显示器（现有：${monitors.map((m) => m.index).join("、")}，用 displays 工具查看）`);
        originX = target.rect.x;
        originY = target.rect.y;
        width = target.rect.w;
        height = target.rect.h;
      }
      if (width <= 0 || height <= 0) throw new Error("无法获取屏幕尺寸");
      this.origin = { x: originX, y: originY };

      const screenDC = n.getDC(null);
      if (!screenDC) throw new Error("GetDC 失败");
      let memDC = null, bitmap = null, oldBitmap = null;
      try {
        memDC = n.createMemDC(screenDC);
        bitmap = n.createBitmap(screenDC, width, height);
        oldBitmap = n.selectObject(memDC, bitmap);
        const ok = n.bitBlt(memDC, width, height, screenDC, originX, originY);
        if (!ok) throw new Error("BitBlt 失败");

        const rgba = Buffer.alloc(width * height * 4);
        const bi = n.allocBitmapInfo(width, height);
        const scanned = n.getDIBits(memDC, bitmap, height, rgba, bi);
        if (scanned === 0) throw new Error("GetDIBits 未返回扫描行");

        // 32bpp 内存布局 BGRA，交换 B/R 得 RGBA（就地转换）。
        for (let i = 0; i < rgba.length; i += 4) {
          const b = rgba[i];
          rgba[i] = rgba[i + 2];
          rgba[i + 2] = b;
        }
        return { width, height, rgba, origin: { x: originX, y: originY } };
      } finally {
        if (memDC && oldBitmap) n.selectObject(memDC, oldBitmap);
        if (bitmap) n.deleteObject(bitmap);
        if (memDC) n.deleteDC(memDC);
        n.releaseDC(null, screenDC);
      }
    });
  }

  /** 截取整个虚拟屏幕（或指定显示器），返回图片 + 坐标契约说明。
   *  0.10.0：优先走原生 sidecar（捕获+降采样+编码全在独立 Rust 进程，主进程零像素活）；
   *  任何失败（缺失/崩溃/超时/协议错/尺寸契约不符）静默回退下方 JS 链路。 */
  async screenshot(display) {
    const viaSidecar = await this.#screenshotViaSidecar(display);
    if (viaSidecar) return viaSidecar;
    const started = Date.now();
    const result = await this.#screenshotViaJs(display);
    this.lastCapture = { via: "js", ms: Date.now() - started, ...(this.lastCapture?.via === "js" ? { sidecarError: this.lastCapture.sidecarError } : {}) };
    return result;
  }

  /** sidecar 截图；返回 null 表示不可用/失败（调用方回退 JS 链路）。 */
  async #screenshotViaSidecar(display) {
    const sidecar = this.captureSidecar;
    if (!sidecar || typeof sidecar.capture !== "function" || sidecar.available?.() === false) {
      return null;
    }
    const cfg = this.#cfg();
    const maxSide = Number(cfg.maxSidePixels) || 0;
    const started = Date.now();
    let r;
    try {
      r = await sidecar.capture({
        display: display ?? null,
        maxSide,
        // 观察窗小帧：与主图同源同帧，长边 640。格式暂用 PNG——已装宿主（≤R104）
        // 的观察窗写死 image/png；宿主支持 JPEG 探测后可切 jpeg 再省 60%+ 载荷。
        frame: this.hostFrame ? { maxSide: 640, quality: 70, format: "png" } : null,
        pngFast: false // 默认档：体积与旧链路同级（快速档大 5 倍，上传更慢）
      });
    } catch (error) {
      r = { ok: false, error: String(error?.message || error) };
    }
    if (r?.ok !== true || !r.png || !(r.width > 0) || !(r.height > 0)) {
      this.lastCapture = { via: "js", sidecarError: r?.error || "sidecar 无返回" };
      return null;
    }
    // 尺寸契约自检：系数由 JS 公式重算（单一事实源），输出尺寸必须与 sidecar 一致。
    const scale = computeScale(r.physicalWidth, r.physicalHeight, maxSide);
    const expected = scaledSize(r.physicalWidth, r.physicalHeight, scale);
    if (expected.width !== r.width || expected.height !== r.height) {
      this.lastCapture = { via: "js", sidecarError: `尺寸契约不符：sidecar ${r.width}x${r.height}，期望 ${expected.width}x${expected.height}` };
      return null;
    }
    this.scale = scale;
    this.origin = { x: r.origin?.x || 0, y: r.origin?.y || 0 };
    this.lastCapture = { via: "sidecar", ms: Date.now() - started, width: r.width, height: r.height, physical: `${r.physicalWidth}x${r.physicalHeight}` };
    if (this.hostFrame && r.frame) {
      try { this.hostFrame(r.frame.bytes.toString("base64"), { width: r.frame.width, height: r.frame.height }); } catch { /* ignore */ }
    }
    const image = { width: r.width, height: r.height };
    return [
      toImageContent(r.png, "screen.png", r.width, r.height),
      { type: "text", text: this.#geometryText(image, { width: r.physicalWidth, height: r.physicalHeight }) }
    ];
  }

  async #screenshotViaJs(display) {
    const c = await this.#capture(display);
    const image = this.#prepareImage(c);
    const png = encodePNG(image);
    /* 0.9.4 观察窗旁路：推 base64 帧给宿主观察窗（fire-and-forget，
       旧宿主/观察窗未开静默——绝不拖累截图主链路）。 */
    if (this.hostFrame) {
      try { this.hostFrame(png.toString("base64"), { width: image.width, height: image.height }); } catch { /* ignore */ }
    }
    return [
      toImageContent(png, "screen.png", image.width, image.height),
      { type: "text", text: this.#geometryText(image, c) }
    ];
  }

  /** 0.9.3 读取用户键鼠空闲时长（ms）——doctor 检查用。 */
  userIdleMs() {
    return this.native.userIdleMs();
  }

  /** 0.9.2 枚举显示器（虚拟屏支持）：几何 + 主屏标记 + 设备描述。 */
  async listDisplays() {
    return await this.#withThreadDpi(async () => this.native.displays());
  }

  /** 读取当前鼠标指针位置（display 坐标 + 物理屏幕坐标）。 */
  async cursorPosition() {
    return await this.#withThreadDpi(async () => {
      const n = await this.#ensureNative();
      if (typeof n.cursorPos !== "function")
        throw new Error("当前系统库不支持读取光标位置（缺少 GetCursorPos）。");
      const p = n.cursorPos();
      const s = this.scale === 1 ? 1 : this.scale;
      return {
        x: Math.round((p.x - this.origin.x) * s),
        y: Math.round((p.y - this.origin.y) * s),
        screenX: p.x,
        screenY: p.y
      };
    });
  }

  #toAbsolute(x, y) {
    const s = this.scale === 1 ? 1 : this.scale;
    return { x: x / s + this.origin.x, y: y / s + this.origin.y };
  }

  /**
   * 侦察当前屏幕的可交互元素（UIA 优先，浏览器扩展 / OmniParser 兜底）。
   * @param {object} [opts]
   * @param {"auto"|"uia"|"omniparser"|"extension"} [opts.backend] 缺省取设置 backend
   * @param {boolean} [opts.annotate=false] true 返回带编号框的 SoM 标注图，否则返回文本清单
   * @param {boolean} [opts.clickableOnly] 缺省取设置 clickableOnly
   * @param {number} [opts.tabId] 目标标签页（仅 extension 后端；缺省取最近聚焦的浏览器标签页）
   */
  async inspect({ backend, annotate = false, clickableOnly, scope, view, tabId } = {}) {
    const cfg = this.#cfg();
    const useBackend = backend ?? cfg.backend ?? "auto";
    const useClickable = clickableOnly ?? cfg.clickableOnly ?? true;
    const useScope = scope ?? cfg.uiaScope ?? "foreground";
    const capture = await this.#capture();
    const image = this.#prepareImage(capture);

    let map = null;
    let uiaError = null;
    let uiaFgPid = 0;

    // 0.8.9 渐进式感知（用户提议）：给模型「简洁优先」的档位选择。
    // 四档 = 范围（前台/全桌面）× 内容（仅可交互/全部）：
    //   simple 前台·仅可交互 → full 前台·全部 → desktop-buttons 桌面·仅可交互 → desktop 桌面·全部
    // 缺省自动链 simple→full→desktop：元素 ≥ minElements 即停在当前档
    // （简洁视图够用就不升级）；view 手动点名则只用该档。
    let progressiveInfo = null;
    if (useBackend === "progressive") {
      const VIEWS = {
        simple: { scope: "foreground", clickableOnly: true, label: "简洁（前台·仅可交互元素）" },
        full: { scope: "foreground", clickableOnly: false, label: "前台·全部内容（含文本）" },
        "desktop-buttons": { scope: "desktop", clickableOnly: true, label: "全桌面·仅可交互（含任务栏/桌面图标）" },
        desktop: { scope: "desktop", clickableOnly: false, label: "全桌面·全部内容" }
      };
      const named = VIEWS[view] ? view : null;
      const chain = named ? [named] : ["simple", "full", "desktop"];
      let lastError = null;
      for (const step of chain) {
        const conf = VIEWS[step];
        try {
          const uia = await inspectViaUia({
            runner: this.uiaRunner,
            timeout: cfg.uiaTimeoutMs,
            scope: conf.scope
          });
          uiaFgPid = uia.foregroundPid;
          map = buildElementMap(uia.elements, "uia", {
            cap: cfg.maxElements,
            clickableOnly: conf.clickableOnly
          });
          progressiveInfo = { view: step, label: conf.label, auto: !named, elements: map.total };
          if (map.total >= (cfg.minElements ?? 3)) break; // 够用就停在简洁档
        } catch (error) {
          lastError = error;
        }
      }
      // 全链失败：progressive 点名了 UIA（非 auto 静默降级），让模型看到真实错误。
      if (!map || (map.total === 0 && lastError)) throw lastError ?? new Error("渐进式感知：UIA 全部档位失败");
      uiaError = null;
    } else if (useBackend === "uia" || useBackend === "auto") {
      let uiaRaw = [];
      try {
        const uia = await inspectViaUia({
          runner: this.uiaRunner,
          timeout: cfg.uiaTimeoutMs,
          scope: useScope
        });
        uiaRaw = uia.elements;
        uiaFgPid = uia.foregroundPid;
      } catch (error) {
        // 静默降级保持 auto 流程，但记下原因：最终空结果时要让模型知道
        // 「没检测到元素」是因为 UIA 挂了，而不是界面真没有可交互元素。
        uiaError = error;
        uiaRaw = [];
      }
      map = buildElementMap(uiaRaw, "uia", { cap: cfg.maxElements });
    }

    // 浏览器扩展（DOM）：显式点名直接用；auto 且 UIA 元素稀疏时先于
    // OmniParser 尝试（本地毫秒级 vs 视觉模型 20s+，网页场景 DOM 即真值）。
    let extError = null;
    let extTabInfo = null;
    const extConnected = !!this.extBridge && this.extBridge.status().connected;
    if (useBackend === "extension" && !this.extBridge)
      throw new Error("浏览器扩展桥未启用：请在设置控制台开启「浏览器扩展桥」并完成配对（见 docs/EXTENSION.md）。");
    const needExt =
      useBackend === "extension" || (useBackend === "auto" && map && map.total < cfg.minElements && extConnected);
    if (needExt) {
      try {
        const ext = await this.extBridge.collectElements({
          ...(tabId != null ? { tabId } : {}),
          max: cfg.extMaxElements ?? cfg.maxElements
        });
        extTabInfo = ext.tab ?? null;
        const viewport = { ...(ext.viewport ?? {}), zoom: ext.zoom ?? 1 };
        const virtual = { x: capture.origin.x, y: capture.origin.y, w: capture.width, h: capture.height };
        // DOM 元素 → 物理屏幕坐标；混合 DPI / 怪异窗口形态可能算飞，兜底过滤。
        const rawList = (ext.elements ?? [])
          .map((el) => ({ ...el, bbox: elementToPhysical(el, viewport) }))
          .filter((el) => withinVirtualScreen(el.bbox, virtual));
        const extMap = buildElementMap(rawList, "extension", { cap: cfg.maxElements });
        if (useBackend === "extension" || (extMap.total > 0 && (!map || extMap.total > map.total)))
          map = extMap;
      } catch (error) {
        // 与 OmniParser 同策略：auto 降级继续（UIA 结果还在），显式 extension 才抛。
        if (useBackend === "extension") throw error;
        extError = error;
      }
    }
    if (useBackend === "extension" && !extConnected && this.extBridge)
      throw new Error("浏览器扩展未连接：请确认扩展已安装并在配对页填入端口与配对码（设置控制台「浏览器扩展桥」卡片），或改用 backend=\"auto\"。");

    // 仅在显式启用 OmniParser 时提供该后端地址。
    const omniEndpoint = cfg.omniEnabled ? cfg.omniEndpoint : undefined;
    // issue #18 问题 3：auto 兜底先过 CUDA 门——无 CUDA 的 CPU 推理一屏 8~13 分钟
    // （用户实机实测），白等 90s 超时后 agent 退化成裸坐标。显式 backend="omniparser"
    // 不拦（模型点名要它）；auto 静默跳过并在结果里说明。
    const autoWantsOmni = useBackend === "auto" && map && map.total < cfg.minElements && omniEndpoint;
    const cudaNote = { skipped: false };
    if (autoWantsOmni && await this.#cudaGate() === false) {
      cudaNote.skipped = true;
      cudaNote.reason = "无 CUDA（纯 CPU 推理一屏约 8~13 分钟，已自动跳过 OmniParser 兜底）";
    }
    const needOmni =
      useBackend === "omniparser" ||
      (autoWantsOmni && !cudaNote.skipped);
    let omniError = null;
    if (needOmni) {
      const imageBase64 = encodePNG(capture).toString("base64");
      try {
        const detections = await parseWithOmniParser({
          endpoint: omniEndpoint,
          imageBase64,
          fetchImpl: this.fetchImpl,
          timeout: cfg.omniTimeoutMs,
          token: this.omniTokenProvider?.() || undefined
        });
        const om = buildElementMap(detections, "omniparser", {
          cap: cfg.maxElements,
          clickableOnly: useClickable
        });
        if (useBackend === "omniparser" || (om.total > 0 && (!map || om.total > map.total)))
          map = om;
      } catch (error) {
        // 0.5.x 实机：auto 模式下 OmniParser 超时会把 UIA 已拿到的结果一起丢掉，
        // 整个 inspect 抛错，模型退化成纯目测坐标、20 轮耗尽任务。
        // 现在：auto 降级用 UIA 结果继续；显式 omniparser 才抛（模型点名要它，静默换后端反而误导）。
        if (useBackend === "omniparser") throw error;
        omniError = error;
      }
    }

    if (!map) map = buildElementMap([], "uia", { cap: cfg.maxElements });
    this.#lastMap = map;
    this.#mutated = false; // 新地图即新事实：写后作废标记随之清除

    // 对模型一律输出 display 坐标；点击仍用 map 里保存的物理绝对坐标。
    const displayMap = toDisplayMap(map, { origin: capture.origin, scale: this.scale });
    const geometry = {
      origin: capture.origin,
      scale: this.scale,
      displayWidth: image.width,
      displayHeight: image.height
    };
    // UIA 挂了且最终没有元素：明确告知原因与出路，别让模型猜「界面没有元素」
    const warning =
      (uiaError && map.total === 0 && useBackend !== "omniparser" && useBackend !== "extension"
        ? `\n⚠ UIA 侦察失败：${uiaError?.message ?? String(uiaError)}。` +
          `目标可能是自绘 UI/游戏，或权限不足（管理员窗口需提权）。` +
          `可运行 doctor 自检，或在设置控制台启用 OmniParser 后用 backend="omniparser" 重试。`
        : "") +
      (extError
        ? `\n⚠ 浏览器扩展兜底未生效（auto 模式已降级为 UIA 结果）：${extError.message}。`
        : "") +
      (omniError
        ? `\n⚠ OmniParser 兜底未生效（auto 模式已降级为 UIA 结果）：${omniError.message}。` +
          `界面为自绘 UI 时元素可能偏少，坐标请配合 screenshot 目测交叉核对。`
        : "") +
      (cudaNote.skipped
        ? `\n⚠ ${cudaNote.reason}。本机建议以 backend="uia" 为主，配合 screenshot 目测。`
        : "");
    // 扩展元素来自某个标签页：把标签页上下文写给模型（点错窗口/标签是高频翻车点）。
    const tabLine =
      extTabInfo && map.source === "extension"
        ? `\n📎 元素来自标签页「${(extTabInfo.title || "").slice(0, 60)}」（${(extTabInfo.url || "").slice(0, 100)}）。` +
          `若这不是你想操作的页面，先用 tabs 工具切换标签页再重新 inspect。`
        : "";
    // 0.8.9 渐进式感知：当前视图标注 + 逐级放宽指引（给模型的「更多提示和选择」）。
    const viewLine = progressiveInfo
      ? `\n🔎 感知视图：${progressiveInfo.label}（元素 ${progressiveInfo.elements} 个${progressiveInfo.auto ? "，简洁优先自动选定" : "，按 view 指定"}）。` +
          `找不到目标时逐级放宽：inspect({view:"full"})=前台全部内容；` +
          `view:"desktop-buttons"=全桌面仅可交互（任务栏/桌面图标）；view:"desktop"=全桌面全部内容。` +
          `纪律：优先简洁视图，够用就不升档（档位越全越慢、干扰越多）。`
      : "";
    // 前台是宿主自身（0.5.4 实机踩坑：模型 focus 不到动态标题窗口，
    // 对着 SecAgent 自己的活动流点了 20+ 次）。此时仍返回元素（兼容
    // 自测场景），但醒目提示先 focus 目标窗口。
    const hostPids = new Set([process.pid, process.ppid].filter(Boolean));
    const selfWarning =
      uiaFgPid && hostPids.has(uiaFgPid)
        ? "\n⚠ 前台窗口是 SecAgent 宿主自身——你几乎一定是想操作别的应用。" +
          "请先用 focus 切换目标窗口（支持进程名正则，如 title:\"QQMusic\"，" +
          "适用于标题是动态内容的播放器等），成功后再重新 inspect；请勿点击本应用自身界面。"
        : "";

    if (annotate) {
      const marked = drawSom(image, displayMap.elements, { x: 0, y: 0 }, {
        scale: this.scale === 1 ? 2 : Math.max(1, Math.round(2 * this.scale))
      });
      return [
        toImageContent(encodePNG(marked), "elements.png", marked.width, marked.height),
        {
          type: "text",
          text:
            selfWarning +
            viewLine +
            tabLine +
            "\n" +
            this.#geometryText(image, capture) +
            "\n框内数字即元素编号，点击时用 click(elementId)。元素清单：\n" +
            describeElements(displayMap, geometry) +
            warning
        }
      ];
    }
    const text = selfWarning + viewLine + tabLine + describeElements(displayMap, geometry);
    return warning || tabLine || viewLine ? text + (warning || "") : text;
  }

  async move(x, y) {
    const arbitration = await this.#arbitrateUser();
    return await this.#withThreadDpi(() => {
      const p = this.#toAbsolute(x, y);
      this.native.setCursorPos(p.x, p.y);
      // 移动落点小环（0.7.3，用户要求「移动同鼠标发光」）：轻量小环，
      // 与点击同款跑马灯但半径更小、时长略短（0.8.3：320ms → 700ms）
      this.#flash(p, "click", 13, { ms: FLASH_MS.move }).catch(() => { /* 无碍 */ });
      return { moved: { x, y } };
    });
  }

  /**
   * 点击：优先按 elementId（坐标取自元素 bbox 中心），否则用相对坐标 x,y。
   * @param {object} target
   * @param {number} [target.elementId]
   * @param {number} [target.x]
   * @param {number} [target.y]
   * @param {"left"|"right"|"middle"} [target.button="left"]
   * @param {boolean} [target.double=false]
   */
  /** 0.9.3 用户活跃让位（不打架第二层）：坐标动作执行前等用户空闲。
   * - 只挂 move/click/drag/scroll/type 等坐标通道；act（UIA 语义）无光标
   *   无焦点天然无冲突，不仲裁。
   * - 异步 Promise 轮询（250ms），不阻塞宿主主进程（插件 in-process 加载）。
   * - 超时后放行继续执行——不让 Agent 死锁；等待与让位原因记入返回值。
   * - fail-open：GetLastInputInfo 不可用（声明失败）时跳过仲裁。 */
  async #arbitrateUser() {
    const cfg = this.#cfg();
    if (cfg?.userArbitration === false) return { arbitration: "off" };
    /* 老测试桩/降级环境 native 面可能缺 0.9.3 方法——缺即视为不可用（fail-open）。 */
    if (typeof this.native.userArbitrationAvailable !== "function" || typeof this.native.userIdleMs !== "function")
      return { arbitration: "unavailable" };
    if (!this.native.userArbitrationAvailable()) return { arbitration: "unavailable" };
    /* Number(undefined)=NaN：|| 对 NaN 兜底成功但 ?? 不兜（0.9.3 测试实锤）——
       统一走 Number.isFinite 门卫。 */
    const idleRaw = Number(cfg?.userArbitrationIdleMs);
    const timeoutRaw = Number(cfg?.userArbitrationTimeoutMs);
    const idleMs = Number.isFinite(idleRaw) ? idleRaw : 2000;
    const timeoutMs = Number.isFinite(timeoutRaw) ? timeoutRaw : 30000;
    if (timeoutMs <= 0) return { arbitration: "disabled" };
    const start = Date.now();
    // 首查即空闲：零延迟直通（绝大多数情况）。
    if (this.native.userIdleMs() >= idleMs) return { arbitration: "clear" };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    while (Date.now() - start < timeoutMs) {
      await sleep(250);
      if (this.native.userIdleMs() >= idleMs) return { arbitration: "waited", waitedMs: Date.now() - start };
    }
    return { arbitration: "timeout", waitedMs: Date.now() - start };
  }

  async clickTarget({ elementId, x, y, button = "left", double = false } = {}) {
    const b = BUTTONS[button];
    if (!b) throw new Error(`不支持的按键：${button}`);

    const arbitration = await this.#arbitrateUser();
    let abs, label;
    if (elementId != null) {
      let el = findElement(this.#lastMap.elements, elementId);
      // 0.8.4 失效重查 fail-closed（对齐 ZCode STALE_STATE）+ 0.8.10 写后作废：
      // id 不在地图、或上次修改类动作后地图可能过期——都自动重 inspect 一次
      //（UIA 遍历顺序稳定，同 id 大概率仍是同一元素），仍找不到才结构化报错。
      // 绝不盲点来历不明的旧编号。
      if (!el || this.#mutated) {
        await this.inspect();
        el = findElement(this.#lastMap.elements, elementId);
      }
      if (!el)
        throw structuredError("STALE_STATE", `元素 #${elementId} 已失效（重查后仍不存在）。请重新 inspect 后用新编号。`);
      abs = { x: el.cx, y: el.cy };
      label = { elementId, name: el.name };
    } else {
      if (x == null || y == null)
        throw new Error("click 需要提供 elementId，或相对坐标 x,y");
      abs = this.#toAbsolute(x, y);
      label = { x, y };
    }

    await this.#withThreadDpi(() => {
      this.native.setCursorPos(abs.x, abs.y);
      const clicks = double ? 2 : 1;
      for (let i = 0; i < clicks; i++) {
        this.native.mouseEvent(b.down, 0);
        this.native.mouseEvent(b.up, 0);
      }
    });
    // 落点视觉标记（#12 → 0.7.3）：宿主发光优先、koffi 兜底；设置可关。
    this.#flash(abs, "click").catch(() => { /* 无碍 */ });
    this.#mutated = true; // 写后作废：点击会改变 UI 状态
    return { clicked: { ...label, button, double }, arbitration };
  }

  /** 兼容接口：在相对坐标 (x,y) 点击。 */
  async click(x, y, button = "left", double = false) {
    return this.clickTarget({ x, y, button, double });
  }

  /** 从一个点拖拽到另一个点。 */
  async drag(fromX, fromY, toX, toY, button = "left") {
    const b = BUTTONS[button];
    if (!b) throw new Error(`不支持的按键：${button}`);
    const arbitration = await this.#arbitrateUser();
    return await this.#withThreadDpi(async () => {
      const from = this.#toAbsolute(fromX, fromY);
      const to = this.#toAbsolute(toX, toY);
      this.native.setCursorPos(from.x, from.y);
      this.native.mouseEvent(b.down, 0);
      // 分步移动：SetCursorPos 一步跳转不产生 mouse-move 事件流，
      // Web 拖放（dragover/drop）与依赖轨迹的窗口会丢事件导致拖拽失败。
      // 短距离（<80px）保持单步，与旧行为一致。
      const dist = Math.hypot(to.x - from.x, to.y - from.y);
      const steps = Math.max(1, Math.min(15, Math.ceil(dist / 80)));
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        this.native.setCursorPos(
          Math.round(from.x + (to.x - from.x) * t),
          Math.round(from.y + (to.y - from.y) * t)
        );
        if (i < steps) await new Promise((resolve) => setTimeout(resolve, 8));
      }
      this.native.mouseEvent(b.up, 0);
      // 拖拽落点发光（终点处，红色）——无碍失败
      try { this.#flash(to, "click", 16, { badge: "拖拽" }).catch(() => {}); } catch { /* ignore */ }
      return { dragged: { from: { x: fromX, y: fromY }, to: { x: toX, y: toY } } };
    });
  }

  /** 在 (x,y) 处垂直滚动；amount 正=向上，负=向下，单位滚轮格。 */
  async scroll(x, y, amount) {
    const n = amount | 0;
    if (!n) throw new Error("滚动量不能为 0");
    const arbitration = await this.#arbitrateUser();
    return await this.#withThreadDpi(async () => {
      const p = this.#toAbsolute(x, y);
      this.native.setCursorPos(p.x, p.y);
      this.native.mouseEvent(MOUSEEVENTF.wheel, n * WHEEL_DELTA);
      // 滚动轻量提示（0.7.3，用户要求）：方向箭头短促渐隐，不喧宾夺主
      this.#flash(p, "scroll", 10, { direction: n > 0 ? 1 : -1 }).catch(() => { /* 无碍 */ });
      this.#mutated = true; // 写后作废：滚动可触发懒加载/列表变化
      return { scrolled: { x, y, amount: n } };
    });
  }

  /**
   * 输入文本（支持中文等全部 Unicode，逐 UTF-16 code unit 发送，含代理对两半）。
   *
   * 0.7.1 根因修复（#12）：旧实现走 keybd_event，其 bScan 参数是 **8 位**，
   * ≥0x100 的 code unit（全部中文）被截断成低 8 位 → 应用收到乱码。
   * 现改走 SendInput（wScan 16 位），一次调用原子提交全部事件；
   * 注入被拒（UIPI，目标为管理员窗口）时给出明确报错而不是静默丢字。
   */
  async type(text) {
    if (typeof text !== "string") throw new Error("type 需要字符串");
    const arbitration = await this.#arbitrateUser();
    return await this.#withThreadDpi(() => {
      if (!text.length) return { typed: { length: 0 }, mode: "none" };

      if (typeof this.native.sendInputKeyboard === "function") {
        const events = [];
        for (let i = 0; i < text.length; i++) {
          const code = text.charCodeAt(i);
          events.push({ vk: 0, scan: code, flags: KEYEVENTF_UNICODE });
          events.push({ vk: 0, scan: code, flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP });
        }
        const accepted = this.native.sendInputKeyboard(events);
        if (accepted < events.length)
          throw new Error(
            `SendInput 只接受了 ${accepted}/${events.length} 个事件——目标很可能是管理员权限窗口（UIPI 拦截）。` +
              `请用管理员身份重启 SecAgent，或改在普通权限窗口输入。`
          );
        // 输入落点发光（光标处，蓝色）——无碍失败
        try { this.#flash(this.native.cursorPos(), "type", 11).catch(() => {}); } catch { /* ignore */ }
        this.#mutated = true; // 写后作废：输入改变控件内容
        return { typed: { length: text.length }, mode: "sendinput" };
      }

      // 兼容路径：旧 native（测试桩/极端环境）退回 keybd_event。
      // 注意该路径 ≥0x100 的字符会被 8 位 bScan 截断（历史已知限制）。
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        this.native.keybdEvent(0, code, KEYEVENTF_UNICODE);
        this.native.keybdEvent(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
      }
      this.#mutated = true; // 写后作废：输入改变控件内容
      return { typed: { length: text.length }, mode: "legacy" };
    });
  }

  /** 按组合键，如 "ctrl+c"、"alt+tab"、"enter"。 */
  async chord(text) {
    const vks = parseChord(text);
    return await this.#withThreadDpi(() => {
      const modifiers = vks.filter(isModifier);
      const mains = vks.filter((vk) => !isModifier(vk));
      if (!mains.length) throw new Error("组合键缺少主键（不能只有修饰键）");

      const press = (vk, flags = 0) => {
        const scan = this.native.mapVirtualKey(vk);
        const ext = EXTENDED_VKS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0;
        this.native.keybdEvent(vk, scan, ext | flags);
      };
      // 中途异常也要释放修饰键，否则 ctrl 会一直卡在按下状态
      try {
        for (const vk of modifiers) press(vk);
        for (const vk of mains) press(vk);
        for (let i = mains.length - 1; i >= 0; i--)
          press(mains[i], KEYEVENTF_KEYUP);
      } finally {
        for (let i = modifiers.length - 1; i >= 0; i--)
          press(modifiers[i], KEYEVENTF_KEYUP);
      }
      // 组合键浮标（0.7.3，用户要求「显示按的什么」）：键帽样式显示
      // 规范化键序列（如 Ctrl+C），随光标位置浮现渐隐。无碍失败。
      try {
        const label = String(text).split("+").map((w) => w.trim()).filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join("+");
        this.#flash(this.native.cursorPos(), "chord", 12, { label }).catch(() => {});
      } catch { /* ignore */ }
      this.#mutated = true; // 写后作废：组合键可触发任意 UI 变化
      return { pressed: text };
    });
  }

  /** 0.8.11 画面签名：原始捕获按 256 字节步长采样后的 sha256（条件等待用）。
   * 采样既压计算量（4K 原始 ~33MB → 采样 ~130KB），又对光标闪烁、
   * 单像素动画等噪声不敏感；安静判定另有 stableMs 时长兜底。 */
  async #screenSignature() {
    const { rgba } = await this.#capture();
    const step = 256;
    const n = Math.max(1, Math.ceil(rgba.length / step));
    const buf = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i += 1) buf[i] = rgba[i * step];
    return createHash("sha256").update(buf).digest("hex");
  }

  /**
   * 0.8.11 画面条件等待（借鉴 dsh-desktop-sidecar desktop_wait）：把「等」做进
   * 工具里，免模型自己跑多轮截图轮询——更准也更快。超时是合法结果而非错误。
   * @param {"quiet"|"change"} mode quiet=画面安静；change=出现变化
   * @param {number} [timeoutMs=15000] 总超时（100ms~120s）
   * @param {number} [pollMs=300] 轮询间隔（100ms~2s）
   * @param {number} [stableMs=800] quiet：连续安静的判定时长
   */
  async waitScreen({ mode = "quiet", timeoutMs = 15000, pollMs = 300, stableMs = 800 } = {}) {
    const deadline = Date.now() + Math.min(Math.max(Number(timeoutMs) || 15000, 100), 120000);
    const poll = Math.min(Math.max(Number(pollMs) || 300, 100), 2000);
    const start = Date.now();
    this.touchActivity(true, "等待界面");
    if (mode === "change") {
      const baseline = await this.#screenSignature();
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, poll));
        this.touchActivity(true, "等待界面");
        const sig = await this.#screenSignature();
        if (sig !== baseline)
          return { waited: true, mode, elapsedMs: Date.now() - start };
        if (Date.now() >= deadline)
          return { waited: false, mode, elapsedMs: Date.now() - start, detail: "超时内画面未变化" };
      }
    }
    // quiet：签名持续 stableMs 不变即安静。
    const stableLimit = Math.max(Number(stableMs) || 800, poll);
    let lastSig = null;
    let lastChange = Date.now();
    for (;;) {
      const sig = await this.#screenSignature();
      if (sig !== lastSig) {
        lastSig = sig;
        lastChange = Date.now();
      } else if (Date.now() - lastChange >= stableLimit) {
        return { waited: true, mode, elapsedMs: Date.now() - start, stableMs: stableLimit };
      }
      if (Date.now() >= deadline)
        return { waited: false, mode, elapsedMs: Date.now() - start, detail: "超时内画面未安静" };
      await new Promise((resolve) => setTimeout(resolve, Math.min(poll, Math.max(deadline - Date.now(), 0))));
    }
  }
}

/** 0.8.4：结构化错误（对齐 ZCode 错误码风格）——message 前缀=码，agent 可按码分支。 */
export function structuredError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

// ---------------------------------------------------------------------------
// 生产实现：koffi FFI。仅在 Windows 真正调用系统 API 时加载。
// ---------------------------------------------------------------------------
/** 加载 user32/gdi32 等系统库，失败时给出可操作的中文报错（而非 koffi 原始异常）。 */
function loadSystemLib(koffi, name) {
  try {
    return koffi.load(name);
  } catch (error) {
    throw new Error(
      `加载 Windows 系统库失败（${name}）：${error?.message ?? error}。请确认在 Windows 上运行，且插件为官方发布包（内含 node_modules/koffi/win32_x64）。`
    );
  }
}

/**
 * koffi 原生层工厂。**同进程必须幂等**：koffi 的具名类型（如 BITMAPINFOHEADER）
 * 在模块全局注册，第二次调用会抛 “Duplicate type name” —— doctor 与 driver
 * 是两条独立加载路径（doctor 每次 loadNative，driver 惰性 #ensureNative），
 * 无缓存时真实时序是：第一次 doctor 全绿，随后 screenshot/key/inspect 全部失败。
 * 因此缓存单例；koffiImpl 仅供测试注入 fake。
 */
let cachedKoffiNative = null;

export function createKoffiNative(koffiImpl) {
  if (cachedKoffiNative) return cachedKoffiNative;
  let koffi;
  if (koffiImpl) {
    koffi = koffiImpl;
  } else {
    try {
      koffi = createRequire(import.meta.url)("koffi");
    } catch {
      throw new Error(
        "缺少依赖 koffi。请重新安装本插件（发布包应包含 node_modules/koffi），或在插件目录执行 npm install。"
      );
    }
  }
  const user32 = loadSystemLib(koffi, "user32.dll");
  const gdi32 = loadSystemLib(koffi, "gdi32.dll");
  // 0.7.4：GetModuleHandleW / GetProcAddress 是 **kernel32** 导出、SetDIBits 是
  // **gdi32** 导出——0.7.2/0.7.3 把它们错挂在 user32，koffi 立即解析抛
  // 「Cannot find function」，整个 native 创建失败连累截图/点击/输入全废
  // （用户实机：Agent 卡在「系统库加载失败」）。
  const kernel32 = loadSystemLib(koffi, "kernel32.dll");

  const GetDC = user32.func("void* GetDC(void* hWnd)");
  const ReleaseDC = user32.func("int ReleaseDC(void* hWnd, void* hDC)");
  const GetSystemMetrics = user32.func("int GetSystemMetrics(int nIndex)");
  const SetCursorPos = user32.func("bool SetCursorPos(int X, int Y)");
  const GetCursorPos = user32.func("bool GetCursorPos(void* lpPoint)");
  const mouse_event = user32.func("void mouse_event(uint32 dwFlags, int dx, int dy, uint32 dwData, uintptr dwExtraInfo)");
  const keybd_event = user32.func("void keybd_event(uint8 bVk, uint8 bScan, uint32 dwFlags, uintptr dwExtraInfo)");
  const SendInput = user32.func("uint32 SendInput(uint32 cInputs, void* pInputs, int cbSize)");
  const MapVirtualKeyW = user32.func("uint32 MapVirtualKeyW(uint32 uCode, uint32 uMapType)");
  // 点击落点标记（#12 → 0.7.4 懒防御）：flash 是**可选视觉功能**，其专属声明
  // 任何失败（归属错/导出缺失）只禁用发光标记并记录原因——绝不连累
  // 截图/点击/输入等动作链路。0.7.3 及以前它挂在顶层，声明失败=整个
  // native 报废（用户实机 Agent 直接卡死）。
  let flashApi = null;
  let flashApiError = null;
  try {
    flashApi = {
      GetModuleHandleW: kernel32.func("void* GetModuleHandleW(str16 name)"),
      GetProcAddress: kernel32.func("intptr GetProcAddress(void* hModule, str name)"), // ANSI 入参
      RegisterClassExW: user32.func("uint16 RegisterClassExW(void* lpWndClass)"),
      CreateWindowExW: user32.func(
        "void* CreateWindowExW(uint32 dwExStyle, str16 class, str16 name, uint32 style, " +
        "int32 x, int32 y, int32 w, int32 h, void* parent, void* menu, void* inst, void* param)"
      ),
      SetDIBits: gdi32.func(
        "int SetDIBits(void* hdc, void* hbmp, uint32 start, uint32 lines, void* bits, void* bmi, uint32 usage)"
      ),
      UpdateLayeredWindow: user32.func(
        "bool UpdateLayeredWindow(void* hwnd, void* hdcDst, void* pptDst, void* psize, " +
        "void* hdcSrc, void* pptSrc, uint32 crKey, void* pblend, uint32 flags)"
      ),
      ShowWindow: user32.func("int ShowWindow(void* hwnd, int nCmdShow)"),
      DestroyWindow: user32.func("bool DestroyWindow(void* hwnd)")
    };
  } catch (error) {
    flashApiError = String(error?.message ?? error);
  }

  // 0.9.2 显示器枚举（虚拟屏支持）：独立懒防御——声明失败只禁用 displays
  // 工具（listDisplays 返回错误说明），绝不连累截图/点击/输入链路。
  let displayApi = null;
  let displayApiError = null;
  try {
    const RectStruct = koffi.struct("CU_DD_Rect", { left: "long", top: "long", right: "long", bottom: "long" });
    // MONITORINFOEXW：cb(4)+rcMonitor(16)+rcWork(16)+dwFlags(4)+szDevice[32]W(64)=104
    const MonitorInfoExW = koffi.struct("CU_DD_MonitorInfoExW", {
      cbSize: "uint32",
      rcMonitor: RectStruct,
      rcWork: RectStruct,
      dwFlags: "uint32",
      szDevice: koffi.array("char16_t", 32)
    });
    // DISPLAY_DEVICEW：4+64+256+4+256+256=840
    const DisplayDeviceW = koffi.struct("CU_DD_DisplayDeviceW", {
      cb: "uint32",
      DeviceName: koffi.array("char16_t", 32),
      DeviceString: koffi.array("char16_t", 128),
      StateFlags: "uint32",
      DeviceID: koffi.array("char16_t", 128),
      DeviceKey: koffi.array("char16_t", 128)
    });
    const GetMonitorInfoW = user32.func("bool GetMonitorInfoW(void* hMonitor, void* lpmi)");
    const EnumDisplayDevicesW = user32.func("bool EnumDisplayDevicesW(str16 device, uint32 index, void* ptr, uint32 flags)");
    const MonitorEnumProc = koffi.proto("int32 __stdcall MonitorEnumProc(void* hMonitor, void* hdc, void* lprc, intptr data)");
    const EnumDisplayMonitors = user32.func("bool EnumDisplayMonitors(void* hdc, void* clip, MonitorEnumProc* cb, intptr data)");
    displayApi = {
      MONITORINFOF_PRIMARY: 1,
      list: () => {
        const handles = [];
        const cb = koffi.register((hmon) => { handles.push(hmon); return 1; }, MonitorEnumProc);
        try {
          if (!EnumDisplayMonitors(null, null, cb, 0)) throw new Error("EnumDisplayMonitors 失败");
        } finally {
          koffi.unregister(cb); // 同步枚举完即注销，防泄漏
        }
        const byDevice = new Map(); // "\.\DISPLAY1" -> {description, isVirtual}
        for (let i = 0; i < 16; i++) {
          const dd = koffi.alloc(DisplayDeviceW, 1);
          koffi.encode(dd, DisplayDeviceW, { cb: 840 });
          if (!EnumDisplayDevicesW(null, i, dd, 0)) break;
          const name = koffi.decode(dd, DisplayDeviceW, 0).DeviceName;
          const desc = koffi.decode(dd, DisplayDeviceW, 0).DeviceString;
          if (typeof name === "string" && name) byDevice.set(name, { description: typeof desc === "string" ? desc : "", deviceId: String(koffi.decode(dd, DisplayDeviceW, 0).DeviceID || "") });
        }
        return handles.map((hmon, index) => {
          const mi = koffi.alloc(MonitorInfoExW, 1);
          if (!GetMonitorInfoW(hmon, mi)) return null;
          const info = koffi.decode(mi, MonitorInfoExW, 0);
          const meta = byDevice.get(info.szDevice) || {};
          return {
            index,
            device: info.szDevice,
            description: meta.description || "",
            primary: (info.dwFlags & 1) === 1,
            rect: { x: info.rcMonitor.left, y: info.rcMonitor.top, w: info.rcMonitor.right - info.rcMonitor.left, h: info.rcMonitor.bottom - info.rcMonitor.top },
            work: { x: info.rcWork.left, y: info.rcWork.top, w: info.rcWork.right - info.rcWork.left, h: info.rcWork.bottom - info.rcWork.top }
          };
        }).filter(Boolean);
      }
    };
  } catch (error) {
    displayApiError = String(error?.message ?? error);
  }

  // 0.9.3 用户活跃检测（不打架第二层）：GetLastInputInfo——坐标动作前查
  // 用户最近键鼠输入，活跃则让位等待。独立懒防御：声明失败只禁用仲裁
  // （fail-open——核心动作不能挂），doctor 可见原因。
  let inputApi = null;
  let inputApiError = null;
  try {
    const LastInputInfo = koffi.struct("CU_LII", { cbSize: "uint32", dwTime: "uint32" });
    const GetLastInputInfo = user32.func("bool GetLastInputInfo(void* plii)");
    const GetTickCount = kernel32.func("uint32 GetTickCount()");
    inputApi = {
      userIdleMs: () => {
        const lii = koffi.alloc(LastInputInfo, 1);
        koffi.encode(lii, LastInputInfo, { cbSize: 8, dwTime: 0 });
        if (!GetLastInputInfo(lii)) throw new Error("GetLastInputInfo 失败");
        const last = koffi.decode(lii, 0, "uint32");
        const now = GetTickCount();
        // 49.7 天回绕：now < last 说明 tick 回绕，按回绕差计算
        return now >= last ? now - last : now + (0x100000000 - last);
      }
    };
  } catch (error) {
    inputApiError = String(error?.message ?? error);
  }

  const CreateCompatibleDC = gdi32.func("void* CreateCompatibleDC(void* hdc)");
  const DeleteDC = gdi32.func("int DeleteDC(void* hdc)");
  const CreateCompatibleBitmap = gdi32.func("void* CreateCompatibleBitmap(void* hdc, int cx, int cy)");
  const SelectObject = gdi32.func("void* SelectObject(void* hdc, void* h)");
  const BitBlt = gdi32.func(
    "bool BitBlt(void* hdcDest, int x, int y, int w, int h, void* hdcSrc, int x1, int y1, uint32 rop)"
  );
  const DeleteObject = gdi32.func("bool DeleteObject(void* ho)");
  const GetDIBits = gdi32.func(
    "int GetDIBits(void* hdc, void* hbm, uint32 start, uint32 cLines, void* lpBits, void* lpbi, uint32 usage)"
  );

  const BitmapInfoHeader = koffi.struct("BITMAPINFOHEADER", {
    biSize: "uint32",
    biWidth: "int32",
    biHeight: "int32",
    biPlanes: "uint16",
    biBitCount: "uint16",
    biCompression: "uint32",
    biSizeImage: "uint32",
    biXPelsPerMeter: "int32",
    biYPelsPerMeter: "int32",
    biClrUsed: "uint32",
    biClrImportant: "uint32"
  });

  const PointStruct = koffi.struct("SA_POINT", { x: "int32", y: "int32" });
  // 点击标记分层窗口（DWM 安全）——布局与 WinUser.h 逐字节对齐：
  const SizeStruct = koffi.struct("SA_SIZE", { cx: "int32", cy: "int32" });
  const BlendFunction = koffi.struct("SA_BLENDFUNC", {
    blendOp: "uint8",            // AC_SRC_OVER=0
    blendFlags: "uint8",         // 0
    sourceConstantAlpha: "uint8", // 255
    alphaFormat: "uint8"         // AC_SRC_ALPHA=1
  });
  const WndClassExW = koffi.struct("SA_WNDCLASSEXW", {
    cbSize: "uint32",        // @0
    style: "uint32",         // @4
    lpfnWndProc: "uintptr",  // @8：DefWindowProcW 原生地址（GetProcAddress）
    cbClsExtra: "int32",     // @16
    cbWndExtra: "int32",     // @20
    hInstance: "void*",      // @24
    hIcon: "void*",          // @32
    hCursor: "void*",        // @40
    hbrBackground: "void*",  // @48
    lpszMenuName: "str16",   // @56
    lpszClassName: "str16",  // @64
    hIconSm: "void*"         // @72
  }); // sizeof=80
  const FLASH_CLASS_NAME = "SecAgentFlash";

  // INPUT（键盘形态，Win64）：显式排布到与 WinUser.h 完全一致的字节布局。
  //   type@0(4) + 联合体对齐填充@4 + wVk@8 + wScan@10 + dwFlags@12 + time@16
  //   + 填充@20 + dwExtraInfo@24 + 联合体尾部填充到 sizeof(INPUT)=40。
  // 不用 koffi.union：MOUSEINPUT 是联合体最大成员（32B），显式 padding 更直
  // 接可控，且可在封送测试里逐偏移验证（koffi.offsetof / decode 按偏移读）。
  const InputStruct = koffi.struct("SA_INPUT", {
    type: "uint32",
    pad0: "uint32",
    wVk: "uint16",
    wScan: "uint16",
    dwFlags: "uint32",
    time: "uint32",
    pad1: "uint32",
    dwExtraInfo: "uintptr",
    tail: "uint32"
  });
  // SendInput 数组类型按长度缓存（koffi.array 是匿名类型，重复创建无注册
  // 冲突，但避免高频 type() 时反复建类型）。
  const inputArrayTypeCache = new Map();
  const inputArrayTypes = (n) => {
    let t = inputArrayTypeCache.get(n);
    if (!t) { t = koffi.array(InputStruct, n); inputArrayTypeCache.set(n, t); }
    return t;
  };

  let SetThreadDpiAwarenessContext = null;
  try {
    // DPI_AWARENESS_CONTEXT 是指针大小的伪句柄（-4 = PER_MONITOR_AWARE_V2）。
    // 不能声明 void* 再 koffi.as(-4, "void*")：koffi 2.16 的 as() 不接受负数，
    // 抛 "Invalid argument"——0.5.2 实机即此症状（doctor 只读 metrics 全绿，
    // screenshot 第一步 #withThreadDpi 就炸）。按 int64 封送可直接传 -4。
    SetThreadDpiAwarenessContext = user32.func(
      "int64 SetThreadDpiAwarenessContext(int64 dpiContext)"
    );
  } catch {
    SetThreadDpiAwarenessContext = null;
  }
  const supportsThreadDpi = typeof SetThreadDpiAwarenessContext === "function";
  const dpiV2Handle = () => -4;

  const native = {
    supportsThreadDpi,
    dpiV2Handle,
    setThreadDpi: (ctx) => SetThreadDpiAwarenessContext(ctx),
    metrics: (i) => GetSystemMetrics(i),
    getDC: (h) => GetDC(h),
    releaseDC: (h, dc) => ReleaseDC(h, dc),
    createMemDC: (dc) => CreateCompatibleDC(dc),
    deleteDC: (dc) => DeleteDC(dc),
    createBitmap: (dc, w, h) => CreateCompatibleBitmap(dc, w, h),
    selectObject: (dc, obj) => SelectObject(dc, obj),
    bitBlt: (dc, w, h, src, ox, oy) => BitBlt(dc, 0, 0, w, h, src, ox, oy, SRCCOPY),
    deleteObject: (o) => DeleteObject(o),
    displays: () => {
      if (!displayApi) throw new Error(`显示器枚举不可用：${displayApiError}`);
      return displayApi.list();
    },
    userIdleMs: () => {
      if (!inputApi) throw new Error(`用户活跃检测不可用：${inputApiError}`);
      return inputApi.userIdleMs();
    },
    userArbitrationAvailable: () => inputApi !== null,
    allocBitmapInfo: (w, h) => {
      // koffi 2.16 的 alloc(type, length) 第二参是元素个数，不是初始值——
      // 旧写法 alloc(结构体, {对象}) 抛 "Unexpected Object value for length"。
      // 先分配再 encode 整个结构体。
      const bi = koffi.alloc(BitmapInfoHeader, 1);
      koffi.encode(bi, BitmapInfoHeader, {
        biSize: 40,
        biWidth: w,
        biHeight: -h,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: 0,
        biSizeImage: w * h * 4,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0
      });
      return bi;
    },
    getDIBits: (dc, bmp, h, bits, bi) =>
      GetDIBits(dc, bmp, 0, h, bits, bi, DIB_RGB_COLORS),
    setCursorPos: (x, y) => SetCursorPos(x, y),
    cursorPos: () => {
      // POINT { LONG x; LONG y; }——koffi 2.16：alloc(type, length) 分配，
      // 读标量用 decode(ptr, offset, "int32")；旧写法 alloc(8) 参数数都不对，
      // decode(p, koffi.pointer("int32"), 8) 则是按 int32* 数组解引用，语义全错。
      const point = koffi.alloc(PointStruct, 1);
      if (!GetCursorPos(point)) throw new Error("GetCursorPos 失败");
      return { x: koffi.decode(point, 0, "int32"), y: koffi.decode(point, 4, "int32") };
    },
    mouseEvent: (flags, data) => mouse_event(flags, 0, 0, data, 0),
    keybdEvent: (vk, scan, flags) => keybd_event(vk, scan, flags, 0),
    mapVirtualKey: (vk) => MapVirtualKeyW(vk, 0),
    /**
     * 批量注入键盘事件（SendInput，一次调用原子提交）。
     * 0.7.1 起用于 type 的 Unicode 输入：keybd_event 的 bScan 只有 8 位，
     * 中文等 ≥0x100 的 code unit 被截断成乱码；SendInput 的 wScan 是 16 位。
     * 封送：koffi.array(InputStruct, n) 匿名数组类型按长度缓存，encode 一次
     * 写整段，decode 按偏移回读已在 koffi-marshaling 测试逐字节验证。
     * @param {{vk:number,scan:number,flags:number}[]} events
     * @returns {number} 实际接受的事件数（<events.length 说明被 UIPI 拦截，
     *   典型场景：目标是管理员权限窗口而插件是普通权限）
     */
    sendInputKeyboard: (events) => {
      if (!events.length) return 0;
      const n = events.length;
      const arrType = inputArrayTypes(n);
      const ptr = koffi.alloc(arrType, 1);
      koffi.encode(ptr, arrType, events.map((e) => ({
        type: 1 /* INPUT_KEYBOARD */,
        pad0: 0,
        wVk: e.vk,
        wScan: e.scan,
        dwFlags: e.flags,
        time: 0,
        pad1: 0,
        dwExtraInfo: 0,
        tail: 0
      })));
      return SendInput(n, ptr, koffi.sizeof(InputStruct));
    },
    /**
     * 操作落点视觉标记（koffi 兜底通道，0.7.3）。
     *
     * 历史：0.7.1 直绘屏幕 DC（GetDC+Ellipse）不进 DWM 合成——实机
     * 不可见；0.7.2 改分层窗口（UpdateLayeredWindow+预乘 alpha）实机
     * **仍然不可见**（两次装机验证；插件 in-process 于 Electron 主进程，
     * 但线程/窗口站/DPI 等因素在 Windows 侧无观测手段）。0.7.3 起
     * **宿主 api.flashMarker 为首选通道**（透明 BrowserWindow+CSS 发光，
     * 必然可见）；本函数仅老宿主兜底，且每步返回诊断（doctor 可见），
     * 不再静默吞错。
     *
     * 注意：调用方应已在 per-monitor aware 线程上下文（#flash 自带
     * #withThreadDpi 包裹）——窗口坐标与动作物理坐标一致解释。
     * @param {number} x 物理绝对坐标
     * @param {number} y
     * @param {number} [radius=13] 环半径（物理像素）
     * @param {"click"|"type"|"focus"|"scroll"} [kind="click"] 颜色语义
     * @param {number} [ms=300] 屏显时长（毫秒）
     * @returns {{via:"native",ok:boolean,stage?:string,error?:string}} 诊断
     */
    flashMarker: (x, y, radius = 13, kind = "click", ms = 300) => {
      const fail = (stage, error) => ({ via: "native", ok: false, stage, error: error ? String(error) : undefined });
      // 0.7.4 懒防御：声明阶段失败（如导出缺失）→ 直接报告，不影响动作
      if (!flashApi) return fail("unavailable", flashApiError);
      try {
        const r = Math.max(4, radius | 0);
        const pad = 4;
        const w = 2 * r + 2 * pad;
        const h = w;

        // 窗口类（进程内一次性注册并缓存）
        if (!native.flashClassAtom) {
          const inst = flashApi.GetModuleHandleW("user32.dll");
          if (!inst) return fail("module");
          const proc = flashApi.GetProcAddress(inst, "DefWindowProcW");
          if (!proc) return fail("proc");
          const wc = koffi.alloc(WndClassExW, 1);
          koffi.encode(wc, WndClassExW, {
            cbSize: koffi.sizeof(WndClassExW),
            style: 0,
            lpfnWndProc: proc,
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: inst,
            hIcon: null,
            hCursor: null,
            hbrBackground: null,
            lpszMenuName: "",
            lpszClassName: FLASH_CLASS_NAME,
            hIconSm: null
          });
          const atom = flashApi.RegisterClassExW(wc);
          if (!atom) return fail("class");
          native.flashClassAtom = atom;
          native.flashHinstance = inst;
        }

        const WS_POPUP = 0x80000000;
        const WS_EX_TOPMOST = 0x8, WS_EX_TOOLWINDOW = 0x80;
        const WS_EX_TRANSPARENT = 0x20, WS_EX_LAYERED = 0x80000, WS_EX_NOACTIVATE = 0x8000000;
        const left = Math.round(x - r - pad), top = Math.round(y - r - pad);
        const hwnd = flashApi.CreateWindowExW(
          WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
          FLASH_CLASS_NAME, "", WS_POPUP, left, top, w, h,
          null, null, native.flashHinstance, null
        );
        if (!hwnd) return fail("window");

        // 预乘 BGRA 像素：色环（±2px 软边）+ 亮中心点。kind 配色与宿主一致。
        const PALETTE = {
          click: [255, 40, 40],   // 红
          type: [63, 140, 255],   // 蓝
          focus: [255, 176, 46],  // 琥珀
          scroll: [160, 107, 255],// 紫
          chord: [155, 208, 255]  // 键帽蓝白
        };
        const [cr, cg, cb] = PALETTE[kind] ?? PALETTE.click;
        const cx = w / 2, cy = h / 2;
        const ringHi = r + 2, ringLo = r - 2;
        const pixels = new Array(w * h);
        for (let py = 0; py < h; py++) {
          for (let px = 0; px < w; px++) {
            const d = Math.hypot(px - cx + 0.5, py - cy + 0.5);
            let a = 0;
            if (d >= ringLo && d <= ringHi) a = 200;
            else if (d < 3.5) a = 235;
            pixels[py * w + px] = a
              ? ((a << 24) | (Math.round(cr * a / 255) << 16) | (Math.round(cg * a / 255) << 8) | Math.round(cb * a / 255)) >>> 0
              : 0;
          }
        }

        // 位图：DIB 头（top-down 32bpp）+ SetDIBits 灌预乘像素到兼容位图
        let dc = null, memDC = null, bmp = null;
        const cleanup = () => {
          const t = setTimeout(() => {
            try { flashApi.DestroyWindow(hwnd); } catch { /* ignore */ }
            try { if (bmp) DeleteObject(bmp); } catch { /* ignore */ }
            try { if (memDC) DeleteDC(memDC); } catch { /* ignore */ }
            try { if (dc) ReleaseDC(null, dc); } catch { /* ignore */ }
          }, Math.max(100, Number(ms) || 300));
          if (t.unref) t.unref();
        };
        try {
          dc = GetDC(null);
          if (!dc) { cleanup(); return fail("getdc"); }
          memDC = CreateCompatibleDC(dc);
          bmp = CreateCompatibleBitmap(dc, w, h);
          SelectObject(memDC, bmp);
          const bmi = koffi.alloc(BitmapInfoHeader, 1);
          koffi.encode(bmi, BitmapInfoHeader, {
            biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32,
            biCompression: 0, biSizeImage: w * h * 4, biXPelsPerMeter: 0,
            biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0
          });
          const pixelType = koffi.array("uint32", w * h);
          const bits = koffi.alloc(pixelType, 1);
          koffi.encode(bits, pixelType, pixels);
          // 0.7.3 修复：SetDIBits 失败也必须走 cleanup（旧路径泄漏窗口+DC）
          if (flashApi.SetDIBits(dc, bmp, 0, h, bits, bmi, 0) === 0) { cleanup(); return fail("setdibits"); }

          const dstPt = koffi.alloc(PointStruct, 1);
          koffi.encode(dstPt, PointStruct, { x: left, y: top });
          const size = koffi.alloc(SizeStruct, 1);
          koffi.encode(size, SizeStruct, { cx: w, cy: h });
          const srcPt = koffi.alloc(PointStruct, 1);
          koffi.encode(srcPt, PointStruct, { x: 0, y: 0 });
          const blend = koffi.alloc(BlendFunction, 1);
          koffi.encode(blend, BlendFunction, {
            blendOp: 0, blendFlags: 0, sourceConstantAlpha: 255, alphaFormat: 1 /* AC_SRC_ALPHA */
          });
          if (!flashApi.UpdateLayeredWindow(hwnd, null, dstPt, size, memDC, srcPt, 0, blend, 2 /* ULW_ALPHA */)) {
            cleanup();
            return fail("ulw");
          }
          flashApi.ShowWindow(hwnd, 4 /* SW_SHOWNOACTIVATE */);
          cleanup();
          return { via: "native", ok: true };
        } catch (error) {
          cleanup();
          return fail("exception", error?.message ?? error);
        }
      } catch (error) {
        return fail("outer", error?.message ?? error);
      }
    }
  };
  native.flashClassAtom = 0;
  native.flashHinstance = null;
  /** flash 声明失败原因（0.7.4 懒防御；null=声明成功）。doctor 诊断用。 */
  Object.defineProperty(native, "flashUnavailable", { value: flashApiError, enumerable: true });
  cachedKoffiNative = native;
  return native;
}

/** 测试专用：重置 koffi 单例（生产代码不得调用）。 */
export function resetKoffiNativeForTest() {
  cachedKoffiNative = null;
}
