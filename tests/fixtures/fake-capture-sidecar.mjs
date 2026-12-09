// 假 sidecar：按 native/capture/src/protocol.rs 的真实帧格式应答。
// 由 tests/capture-sidecar.test.mjs 以真实子进程（node 本文件）方式拉起，
// 端到端验证客户端的 spawn / 帧解析 / 熔断逻辑。
//
// 测试钩子（通过 capture 的 display 参数触发，不影响正常路径）：
//   display=1337  不应答（测超时）
//   display=1338  带请求直接退出（测崩溃熔断）
//   display=1339  stdout 写非帧垃圾（测协议错熔断）
//   display=1340  正常应答后自退（测空闲退出不算故障）

const input = process.stdin;
const output = process.stdout;

let buf = Buffer.alloc(0);
let pendingReq = null; // 请求行已到但二进制输入未齐：暂存，等下一块

function frame(header, buffers) {
  const h = Buffer.from(JSON.stringify(header));
  const parts = [Buffer.alloc(4), h, Buffer.alloc(4)];
  parts[0].writeUInt32LE(h.length);
  parts[2].writeUInt32LE(buffers.length);
  for (const b of buffers) {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length);
    parts.push(len, b);
  }
  return Buffer.concat(parts);
}

function write(header, buffers = []) {
  output.write(frame(header, buffers));
}

function handle(req, data) {
  const { id, cmd } = req;
  if (cmd === "ping") {
    return write({ id, ok: true, version: "0.1.0-test", platform: "test", payloads: [] });
  }
  if (cmd === "capture") {
    if (req.display === 1337) return; // 挂起
    if (req.display === 1338) process.exit(3); // 崩溃
    if (req.display === 1339) return output.write("this is not a frame at all"); // 协议垃圾
    const pw = 2560;
    const ph = 1440;
    const maxSide = req.maxSide || 0;
    const longest = Math.max(pw, ph);
    const scale = maxSide > 0 && longest > maxSide ? maxSide / longest : 1;
    const w = Math.max(1, Math.round(pw * scale));
    const h = Math.max(1, Math.round(ph * scale));
    const useRaw = req.raw === true;
    const main = Buffer.from(useRaw ? `RGB:${w}x${h}` : `PNG:${w}x${h}`);
    const meta = [{ format: useRaw ? "rgb" : "png", width: w, height: h }];
    const buffers = [main];
    if (req.frame) {
      meta.push({ format: req.frame.format || "jpeg", width: 640, height: 360 });
      buffers.push(Buffer.from("FRAME"));
    }
    write({ id, ok: true, width: w, height: h, physicalWidth: pw, physicalHeight: ph, scale, origin: { x: -1920, y: 0 }, payloads: meta }, buffers);
    if (req.display === 1340) setImmediate(() => process.exit(0)); // 应答后空闲自退
    return;
  }
  if (cmd === "encode") {
    return write({ id, ok: true, payloads: [{ format: req.format, width: req.width, height: req.height }] }, [Buffer.from(data).reverse()]);
  }
  write({ id, ok: false, error: `unknown cmd ${cmd}` });
}

function drain() {
  for (;;) {
    if (pendingReq) {
      if (buf.length < pendingReq.inLen) return;
      const data = buf.subarray(0, pendingReq.inLen);
      buf = buf.subarray(pendingReq.inLen);
      const req = pendingReq;
      pendingReq = null;
      handle(req, data);
      continue;
    }
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
    buf = buf.subarray(nl + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    const inLen = req.inLen || 0;
    if (inLen > 0 && buf.length < inLen) {
      pendingReq = req; // 二进制输入未齐，等下一块
      return;
    }
    const data = inLen > 0 ? buf.subarray(0, inLen) : Buffer.alloc(0);
    if (inLen > 0) buf = buf.subarray(inLen);
    handle(req, data);
  }
}

input.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  drain();
});
