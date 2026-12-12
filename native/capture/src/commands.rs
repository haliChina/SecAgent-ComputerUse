//! 命令处理：capture / encode / ping → (响应头, 载荷列表)。
//!
//! capture 一次捕获可同时产出两路输出：
//!   payload[0]  模型截图（按 maxSide 盒式降采样后 PNG；raw=true 时给 RGB 原始像素）
//!   payload[1]  可选观察窗小帧（默认 JPEG q70，长边 640）——与主图同源同帧，无需二次捕获

use serde_json::{json, Value};

use crate::capture::{capture, CaptureSpec};
use crate::encode::{encode_jpeg, encode_png};
use crate::protocol::{err_header, ok_header, Payload, Request};
use crate::scale::{box_downscale, compute_scale, BgraImage, RgbImage};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn handle(req: &Request) -> (Value, Vec<Payload>) {
    match req.cmd.as_str() {
        "ping" => (
            ok_header(req.id, json!({ "version": VERSION, "platform": std::env::consts::OS, "maxInputBytes": u32::MAX as u64 }), &[]),
            vec![],
        ),
        "capture" => capture_cmd(req),
        "encode" => encode_cmd(req),
        other => (err_header(req.id, &format!("未知命令：{other}")), vec![]),
    }
}

fn u64_of(v: &Value, key: &str, default: u64) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(default)
}

fn capture_cmd(req: &Request) -> (Value, Vec<Payload>) {
    let params = &req.params;
    let display = u64_of(params, "display", u64::MAX);
    let display = if display == u64::MAX { None } else { Some(display as u32) };
    let max_side = u64_of(params, "maxSide", 0).min(u32::MAX as u64) as u32;
    let raw = params.get("raw").and_then(Value::as_bool).unwrap_or(false);
    let png_fast = params.get("pngFast").and_then(Value::as_bool).unwrap_or(true);

    let cap = match capture(CaptureSpec { display }) {
        Ok(c) => c,
        Err(e) => return (err_header(req.id, &e), vec![]),
    };
    let (pw, ph) = (cap.bgra.width, cap.bgra.height);
    let scale = compute_scale(pw, ph, max_side);
    let img = match box_downscale(&cap.bgra, scale) {
        Ok(i) => i,
        Err(e) => return (err_header(req.id, &e), vec![]),
    };

    let RgbImage { width, height, data } = img;
    let main = if raw {
        Payload { format: "rgb".into(), width, height, bytes: data }
    } else {
        match encode_png(&RgbImage { width, height, data }, png_fast) {
            Ok(bytes) => Payload { format: "png".into(), width, height, bytes },
            Err(e) => return (err_header(req.id, &e), vec![]),
        }
    };
    let mut payloads = vec![main];

    if let Some(frame) = params.get("frame").filter(|v| v.is_object()) {
        let f_max = u64_of(frame, "maxSide", 640).min(u32::MAX as u64) as u32;
        let quality = u64_of(frame, "quality", 70).min(100) as u8;
        let format = frame.get("format").and_then(Value::as_str).unwrap_or("jpeg");
        let f_scale = compute_scale(pw, ph, f_max);
        let fimg = match box_downscale(&cap.bgra, f_scale) {
            Ok(i) => i,
            Err(e) => return (err_header(req.id, &e), vec![]),
        };
        // 观察帧 PNG 用默认压缩档：CI 实测快速档 640px 帧达 460KB（主图 1568px 默认档才 208KB），
        // 帧是每张截图都要推给宿主观察窗的载荷，体积比十几毫秒编码时间重要。
        let bytes = if format == "png" {
            encode_png(&fimg, false)
        } else {
            encode_jpeg(&fimg, quality)
        };
        match bytes {
            Ok(b) => payloads.push(Payload { format: format.to_string(), width: fimg.width, height: fimg.height, bytes: b }),
            Err(e) => return (err_header(req.id, &e), vec![]),
        }
    }

    let header = ok_header(
        req.id,
        json!({
            "width": width,
            "height": height,
            "physicalWidth": pw,
            "physicalHeight": ph,
            "scale": scale,
            "origin": { "x": cap.origin_x, "y": cap.origin_y },
            "display": display,
        }),
        &payloads,
    );
    (header, payloads)
}

fn encode_cmd(req: &Request) -> (Value, Vec<Payload>) {
    let p = &req.params;
    let width = u64_of(p, "width", 0).min(u32::MAX as u64) as u32;
    let height = u64_of(p, "height", 0).min(u32::MAX as u64) as u32;
    let format = p.get("format").and_then(Value::as_str).unwrap_or("png");
    let quality = u64_of(p, "quality", 80).min(100) as u8;
    let input_format = p.get("inputFormat").and_then(Value::as_str).unwrap_or("bgra");
    if width == 0 || height == 0 {
        return (err_header(req.id, "width/height 必须为正"), vec![]);
    }
    let bytes = match input_format {
        "bgra" => {
            let src = BgraImage { width, height, data: req.input.clone() };
            match box_downscale(&src, 1.0) {
                Ok(img) => encode(&img, format, quality),
                Err(e) => Err(e),
            }
        }
        "rgb" => {
            let img = RgbImage { width, height, data: req.input.clone() };
            if img.data.len() != width as usize * height as usize * 3 {
                Err("RGB 数据长度与尺寸不符".into())
            } else {
                encode(&img, format, quality)
            }
        }
        other => Err(format!("未知 inputFormat：{other}")),
    };
    match bytes {
        Ok(b) => {
            let payloads = vec![Payload { format: format.to_string(), width, height, bytes: b }];
            (ok_header(req.id, json!({}), &payloads), payloads)
        }
        Err(e) => (err_header(req.id, &e), vec![]),
    }
}

fn encode(img: &RgbImage, format: &str, quality: u8) -> Result<Vec<u8>, String> {
    match format {
        "png" => encode_png(img, true),
        "jpeg" | "jpg" => encode_jpeg(img, quality),
        other => Err(format!("未知 format：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Request;

    fn req(cmd: &str, params: Value, input: Vec<u8>) -> Request {
        Request { id: 9, cmd: cmd.into(), params, input }
    }

    #[test]
    fn ping_reports_version() {
        let (hdr, _) = handle(&req("ping", json!({}), vec![]));
        assert_eq!(hdr["ok"], true);
        assert_eq!(hdr["version"], VERSION);
        assert_eq!(hdr["id"], 9);
    }

    #[test]
    fn unknown_cmd_is_error() {
        let (hdr, payloads) = handle(&req("explode", json!({}), vec![]));
        assert_eq!(hdr["ok"], false);
        assert!(hdr["error"].as_str().unwrap().contains("未知命令"));
        assert!(payloads.is_empty());
    }

    #[test]
    fn encode_bgra_input_produces_png_and_jpeg() {
        let bgra: Vec<u8> = (0..4u8 * 4).collect(); // 2x2
        for (format, magic) in [("png", b"\x89PNG".as_slice()), ("jpeg", b"\xFF\xD8".as_slice())] {
            let (hdr, payloads) = handle(&req(
                "encode",
                json!({ "width": 2, "height": 2, "format": format, "inputFormat": "bgra" }),
                bgra.clone(),
            ));
            assert_eq!(hdr["ok"], true, "{format}");
            assert_eq!((payloads[0].width, payloads[0].height), (2, 2));
            assert_eq!(&payloads[0].bytes[..magic.len()], magic);
        }
    }

    #[test]
    fn encode_rejects_length_mismatch_and_bad_format() {
        let (hdr, _) = handle(&req("encode", json!({ "width": 2, "height": 2, "inputFormat": "rgb" }), vec![0; 10]));
        assert_eq!(hdr["ok"], false);
        let (hdr, _) = handle(&req("encode", json!({ "width": 2, "height": 2, "format": "webp" }), vec![0; 16]));
        assert_eq!(hdr["ok"], false);
        let (hdr, _) = handle(&req("encode", json!({ "width": 0, "height": 2 }), vec![0; 16]));
        assert_eq!(hdr["ok"], false);
    }
}
