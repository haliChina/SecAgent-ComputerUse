//! 帧协议（stdin/stdout，二进制安全）。
//!
//! 请求（stdin）：一行 JSON（`\n` 结尾）+ 可选输入载荷。
//!   {"id":1,"cmd":"capture","inLen":0,...参数}
//!   {"id":2,"cmd":"encode","inLen":N,...参数}\n<N 字节原始像素>
//! 响应（stdout）：[u32 LE 头长度][头 JSON][u32 LE 载荷数]{[u32 LE 长度][字节]}*
//!   头：{"id":1,"ok":true,...,"payloads":[{"format":"png","width":1568,"height":882}]}
//!   失败：{"id":1,"ok":false,"error":"..."}（无载荷）
//!
//! 为什么不用 JSON+base64：base64 膨胀 33% 且 JS 侧还要再解一遍；
//! 二进制帧直接对应 Buffer 零拷贝切片。

use std::io::{BufRead, Write};

use serde_json::{json, Value};

#[derive(Debug)]
pub struct Request {
    pub id: u64,
    pub cmd: String,
    pub params: Value,
    pub input: Vec<u8>,
}

#[derive(Debug)]
pub struct Payload {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
}

/// 读一条请求；EOF 返回 Ok(None)。解析失败返回 Err（调用方回错误帧后退出）。
pub fn read_request<R: BufRead>(reader: &mut R) -> std::io::Result<Option<Request>> {
    let mut line = String::new();
    let n = reader.read_line(&mut line)?;
    if n == 0 {
        return Ok(None);
    }
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        // 空行：跳过（容忍对端写入的分隔空行）
        return read_request(reader);
    }
    let value: Value = serde_json::from_str(trimmed)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, format!("请求 JSON 非法：{e}")))?;
    let id = value.get("id").and_then(Value::as_u64).unwrap_or(0);
    let cmd = value
        .get("cmd")
        .and_then(Value::as_str)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "请求缺少 cmd"))?
        .to_string();
    let in_len = value.get("inLen").and_then(Value::as_u64).unwrap_or(0) as usize;
    let mut input = vec![0u8; in_len];
    if in_len > 0 {
        reader.read_exact(&mut input)?;
    }
    Ok(Some(Request { id, cmd, params: value, input }))
}

pub fn write_response<W: Write>(w: &mut W, header: &Value, payloads: &[Payload]) -> std::io::Result<()> {
    let hdr = serde_json::to_vec(header).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    w.write_all(&(hdr.len() as u32).to_le_bytes())?;
    w.write_all(&hdr)?;
    w.write_all(&(payloads.len() as u32).to_le_bytes())?;
    for p in payloads {
        w.write_all(&(p.bytes.len() as u32).to_le_bytes())?;
        w.write_all(&p.bytes)?;
    }
    w.flush()
}

/// 便捷：成功帧（附加字段 + 载荷描述）。
pub fn ok_header(id: u64, extra: Value, payloads: &[Payload]) -> Value {
    let mut v = json!({ "id": id, "ok": true });
    if let (Value::Object(dst), Value::Object(src)) = (&mut v, &extra) {
        for (k, val) in src {
            dst.insert(k.clone(), val.clone());
        }
    }
    v["payloads"] = Value::Array(
        payloads
            .iter()
            .map(|p| json!({ "format": p.format, "width": p.width, "height": p.height, "bytes": p.bytes.len() }))
            .collect(),
    );
    v
}

pub fn err_header(id: u64, error: &str) -> Value {
    json!({ "id": id, "ok": false, "error": error })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn request_without_payload() {
        let mut r = Cursor::new(b"{\"id\":7,\"cmd\":\"capture\",\"maxSide\":1568}\n".to_vec());
        let req = read_request(&mut r).unwrap().unwrap();
        assert_eq!(req.id, 7);
        assert_eq!(req.cmd, "capture");
        assert_eq!(req.params["maxSide"], 1568);
        assert!(req.input.is_empty());
        assert!(read_request(&mut r).unwrap().is_none(), "EOF → None");
    }

    #[test]
    fn request_with_binary_payload_and_crlf() {
        let mut bytes = b"{\"id\":1,\"cmd\":\"encode\",\"inLen\":4}\n".to_vec();
        bytes.extend_from_slice(&[0, 255, 10, 13]);
        bytes.extend_from_slice(b"\r\n{\"id\":2,\"cmd\":\"ping\"}\r\n");
        let mut r = Cursor::new(bytes);
        let a = read_request(&mut r).unwrap().unwrap();
        assert_eq!(a.input, vec![0, 255, 10, 13], "二进制载荷可含任意字节");
        let b = read_request(&mut r).unwrap().unwrap();
        assert_eq!(b.id, 2, "CRLF 与空行均容忍");
    }

    #[test]
    fn invalid_json_is_invalid_data() {
        let mut r = Cursor::new(b"{not json}\n".to_vec());
        assert_eq!(read_request(&mut r).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    }

    #[test]
    fn response_frame_round_trip_layout() {
        let payloads = vec![Payload { format: "png".into(), width: 2, height: 1, bytes: vec![1, 2, 3] }];
        let hdr = ok_header(5, json!({ "scale": 0.5 }), &payloads);
        let mut out = Vec::new();
        write_response(&mut out, &hdr, &payloads).unwrap();

        let hdr_len = u32::from_le_bytes(out[0..4].try_into().unwrap()) as usize;
        let hdr: Value = serde_json::from_slice(&out[4..4 + hdr_len]).unwrap();
        assert_eq!(hdr["id"], 5);
        assert_eq!(hdr["ok"], true);
        assert_eq!(hdr["scale"], 0.5);
        assert_eq!(hdr["payloads"][0]["bytes"], 3);
        let mut p = 4 + hdr_len;
        let n = u32::from_le_bytes(out[p..p + 4].try_into().unwrap());
        assert_eq!(n, 1);
        p += 4;
        let len = u32::from_le_bytes(out[p..p + 4].try_into().unwrap());
        assert_eq!(len, 3);
        assert_eq!(&out[p + 4..p + 7], &[1, 2, 3]);
        assert_eq!(out.len(), p + 7, "帧尾无多余字节");
    }

    #[test]
    fn error_header_shape() {
        let h = err_header(3, "BitBlt 失败");
        assert_eq!(h["ok"], false);
        assert_eq!(h["error"], "BitBlt 失败");
        assert_eq!(h["id"], 3);
    }
}
