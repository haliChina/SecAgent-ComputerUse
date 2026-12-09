//! 盒式降采样——`driver/scale.mjs` 的逐字移植（坐标契约的另一半）。
//!
//! 为什么必须逐字一致：模型看到的截图尺寸与 `scale` 系数决定所有 x,y 的换算
//! （`toDisplay`/`boxToDisplay`）。sidecar 算出的 (dw, dh) 若与 JS 的 `scaledSize`
//! 差 1px，点击就会系统性偏移。因此目标尺寸公式与源矩形取整规则原样照搬：
//!   dw = max(1, round(w*scale))；x0 = floor(dx*xRatio)；x1 = min(w, max(x0+1, ceil((dx+1)*xRatio)))
//! 并用 JS 侧生成的向量做回归（tests 见文件尾）。

/// 对应 JS `computeScale`：长边上限 → 缩放系数（<=1，永不放大；maxSide<=0 不缩放）。
pub fn compute_scale(width: u32, height: u32, max_side: u32) -> f64 {
    let longest = width.max(height);
    if max_side == 0 || longest <= max_side {
        return 1.0;
    }
    max_side as f64 / longest as f64
}

/// 对应 JS `scaledSize`：至少 1px。
pub fn scaled_size(width: u32, height: u32, scale: f64) -> (u32, u32) {
    if scale == 1.0 {
        return (width, height);
    }
    // JS Math.round：正数四舍五入（.5 向上）；f64::round 对正数同义。
    let dw = ((width as f64 * scale).round() as i64).max(1) as u32;
    let dh = ((height as f64 * scale).round() as i64).max(1) as u32;
    (dw, dh)
}

/// 源图：top-down BGRA（GetDIBits 32bpp 的原生布局，负高度=自顶向下）。
#[derive(Debug)]
pub struct BgraImage {
    pub width: u32,
    pub height: u32,
    /// 长度 = width*height*4
    pub data: Vec<u8>,
}

/// 目标图：RGB 8-bit（PNG 走 RGB 省掉恒为 255 的 alpha 通道；像素值与旧 RGBA 输出一致）。
#[derive(Debug)]
pub struct RgbImage {
    pub width: u32,
    pub height: u32,
    /// 长度 = width*height*3
    pub data: Vec<u8>,
}

/// 盒式降采样（对应 JS `scaleImage`）+ BGRA→RGB。scale==1 时仅做通道转换。
///
/// 每个目标像素取源矩形均值，整数除法截断（JS `(r / n) | 0` 语义）。
pub fn box_downscale(src: &BgraImage, scale: f64) -> Result<RgbImage, String> {
    let (w, h) = (src.width as usize, src.height as usize);
    if src.data.len() != w * h * 4 {
        return Err(format!(
            "BGRA 数据长度应为 {}，实际 {}",
            w * h * 4,
            src.data.len()
        ));
    }
    if !(scale > 0.0) {
        return Err(format!("scale 非法：{scale}"));
    }
    let (dw, dh) = scaled_size(src.width, src.height, scale);
    let (dw, dh) = (dw as usize, dh as usize);
    let mut out = vec![0u8; dw * dh * 3];

    if dw == w && dh == h {
        // scale===1：原尺寸，仅 BGRA→RGB
        for i in 0..w * h {
            let s = i * 4;
            let d = i * 3;
            out[d] = src.data[s + 2];
            out[d + 1] = src.data[s + 1];
            out[d + 2] = src.data[s];
        }
        return Ok(RgbImage { width: dw as u32, height: dh as u32, data: out });
    }

    let x_ratio = w as f64 / dw as f64;
    let y_ratio = h as f64 / dh as f64;
    for dy in 0..dh {
        let y0 = (dy as f64 * y_ratio).floor() as usize;
        let y1 = h.min(((dy + 1) as f64 * y_ratio).ceil() as usize).max(y0 + 1);
        for dx in 0..dw {
            let x0 = (dx as f64 * x_ratio).floor() as usize;
            let x1 = w.min(((dx + 1) as f64 * x_ratio).ceil() as usize).max(x0 + 1);
            let (mut r, mut g, mut b, mut a) = (0u64, 0u64, 0u64, 0u64);
            let mut n = 0u64;
            for sy in y0..y1 {
                let mut i = (sy * w + x0) * 4;
                for _ in x0..x1 {
                    b += src.data[i] as u64;
                    g += src.data[i + 1] as u64;
                    r += src.data[i + 2] as u64;
                    a += src.data[i + 3] as u64;
                    n += 1;
                    i += 4;
                }
            }
            let o = (dy * dw + dx) * 3;
            out[o] = (r / n) as u8;
            out[o + 1] = (g / n) as u8;
            out[o + 2] = (b / n) as u8;
            let _ = a; // 与 JS 同步累加（alpha 恒 255，输出不含 alpha）
        }
    }
    Ok(RgbImage { width: dw as u32, height: dh as u32, data: out })
}

#[cfg(test)]
mod tests {
    use super::*;

    // —— 向量由 JS scale.mjs 实算得出（见 tests/scale-vectors.md），锁死尺寸契约 ——
    #[test]
    fn scale_dims_match_js_vectors() {
        let cases: &[(u32, u32, u32, f64, u32, u32)] = &[
            (2560, 1440, 1568, 0.6125, 1568, 882),
            (1920, 1080, 1568, 1568.0 / 1920.0, 1568, 882),
            (3840, 2160, 1568, 1568.0 / 3840.0, 1568, 882),
            (1366, 768, 1568, 1.0, 1366, 768),
            (2560, 1440, 0, 1.0, 2560, 1440),
            (1001, 333, 250, 250.0 / 1001.0, 250, 83),
        ];
        for (w, h, max_side, s, dw, dh) in cases {
            let scale = compute_scale(*w, *h, *max_side);
            assert!((scale - s).abs() < 1e-12, "scale({w},{h},{max_side})");
            assert_eq!(scaled_size(*w, *h, scale), (*dw, *dh), "size({w},{h},{max_side})");
        }
    }

    fn bgra(px: &[(u8, u8, u8)]) -> BgraImage {
        let w = px.len() as u32;
        let mut data = Vec::new();
        for (b, g, r) in px {
            data.extend_from_slice(&[*b, *g, *r, 255]);
        }
        BgraImage { width: w, height: 1, data }
    }

    #[test]
    fn bgra_to_rgb_at_scale_one() {
        let img = BgraImage { width: 2, height: 1, data: vec![1, 2, 3, 255, 4, 5, 6, 255] };
        let out = box_downscale(&img, 1.0).unwrap();
        assert_eq!((out.width, out.height), (2, 1));
        assert_eq!(out.data, vec![3, 2, 1, 6, 5, 4], "BGRA→RGB 交换");
    }

    #[test]
    fn box_average_matches_js_truncation() {
        // 4 px 横向 → 1 px：均值整数截断（JS `(r/n)|0`）：R=(30+31+32+33)/4=31（31.5 截断）
        let img = bgra(&[(10, 20, 30), (11, 21, 31), (12, 22, 32), (13, 23, 33)]);
        let out = box_downscale(&img, 0.25).unwrap();
        assert_eq!((out.width, out.height), (1, 1));
        assert_eq!(out.data, vec![31, 21, 11]);
    }

    #[test]
    fn box_source_rect_edges_match_js() {
        // 3 px → 2 px（xRatio=1.5）：dx0 取 [0,2)，dx1 取 [1,3)——与 JS floor/ceil 规则一致
        let img = bgra(&[(0, 0, 10), (0, 0, 20), (0, 0, 40)]);
        let out = box_downscale(&img, 2.0 / 3.0).unwrap();
        assert_eq!((out.width, out.height), (2, 1));
        assert_eq!(out.data[0], 15, "dx0=(10+20)/2（RGB 布局 R 在前）");
        assert_eq!(out.data[3], 30, "dx1=(20+40)/2");
    }

    #[test]
    fn rejects_bad_input() {
        let img = BgraImage { width: 2, height: 1, data: vec![0; 7] };
        assert!(box_downscale(&img, 1.0).is_err());
        let ok = BgraImage { width: 2, height: 1, data: vec![0; 8] };
        assert!(box_downscale(&ok, 0.0).is_err());
    }
}

