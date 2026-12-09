//! 编码：PNG（RGB 8-bit）与 JPEG。纯 Rust 实现（png / jpeg-encoder），无 C 依赖。
//!
//! 选型说明：截图主链路对「快」比「小」更敏感（Agent 一次任务几十张截图），
//! PNG 用 Fast 压缩——体积略大 10~20%，编码时间约为默认档的一半。

use crate::scale::RgbImage;

pub fn encode_png(img: &RgbImage, fast: bool) -> Result<Vec<u8>, String> {
    if img.data.len() != img.width as usize * img.height as usize * 3 {
        return Err("RGB 数据长度与尺寸不符".into());
    }
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, img.width, img.height);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(if fast { png::Compression::Fast } else { png::Compression::Default });
        let mut writer = enc.write_header().map_err(|e| format!("PNG header：{e}"))?;
        writer.write_image_data(&img.data).map_err(|e| format!("PNG 数据：{e}"))?;
    }
    Ok(out)
}

pub fn encode_jpeg(img: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    if img.data.len() != img.width as usize * img.height as usize * 3 {
        return Err("RGB 数据长度与尺寸不符".into());
    }
    let (w, h) = (img.width, img.height);
    if w == 0 || h == 0 || w > u16::MAX as u32 || h > u16::MAX as u32 {
        return Err(format!("JPEG 尺寸不支持：{w}x{h}"));
    }
    let mut out = Vec::new();
    let enc = jpeg_encoder::Encoder::new(&mut out, quality.clamp(1, 100));
    enc.encode(&img.data, w as u16, h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| format!("JPEG 编码：{e}"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn img(w: u32, h: u32, f: impl Fn(usize) -> u8) -> RgbImage {
        RgbImage { width: w, height: h, data: (0..w as usize * h as usize * 3).map(f).collect() }
    }

    #[test]
    fn png_round_trip_fast_and_default() {
        let src = img(16, 9, |i| (i * 7 % 251) as u8);
        for fast in [true, false] {
            let bytes = encode_png(&src, fast).unwrap();
            assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
            let decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
            let mut reader = decoder.read_info().unwrap();
            assert_eq!((reader.info().width, reader.info().height), (16, 9));
            let mut buf = vec![0u8; reader.output_buffer_size()];
            let info = reader.next_frame(&mut buf).unwrap();
            assert_eq!(info.color_type, png::ColorType::Rgb);
            assert_eq!(&buf[..src.data.len()], &src.data[..], "像素无损");
        }
    }

    #[test]
    fn jpeg_has_soi_eoi_and_reasonable_size() {
        let src = img(64, 64, |i| (i * 13 % 256) as u8);
        let bytes = encode_jpeg(&src, 70).unwrap();
        assert_eq!(&bytes[..2], &[0xFF, 0xD8], "SOI");
        assert_eq!(&bytes[bytes.len() - 2..], &[0xFF, 0xD9], "EOI");
        assert!(bytes.len() > 100 && bytes.len() < src.data.len());
    }

    #[test]
    fn rejects_mismatched_input() {
        let bad = RgbImage { width: 2, height: 2, data: vec![0; 10] };
        assert!(encode_png(&bad, true).is_err());
        assert!(encode_jpeg(&bad, 80).is_err());
    }

    /// 贴近真实桌面截图的合成图：大块窗口底色 + 文字笔画 + 照片噪声块 + 图标边缘。
    fn realistic(w: u32, h: u32) -> RgbImage {
        let (w, h) = (w as usize, h as usize);
        let mut data = vec![0u8; w * h * 3];
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut rnd = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let bands = [(0usize, h * 45 / 100, [242u8, 243, 245]), (h * 45 / 100, h * 88 / 100, [255, 255, 255]), (h * 88 / 100, h, [32, 33, 36])];
        for y in 0..h {
            let base = bands.iter().find(|(a, b, _)| y >= *a && y < *b).map(|(_, _, c)| *c).unwrap_or([255, 255, 255]);
            for x in 0..w {
                let d = (y * w + x) * 3;
                let g = (x / 400) as u8; // 列间 1 级灰度差，模拟分栏
                data[d] = base[0].saturating_sub(g);
                data[d + 1] = base[1].saturating_sub(g);
                data[d + 2] = base[2].saturating_sub(g);
            }
        }
        // 文字笔画：行高 18、字宽 7~9，占上部与中部
        for _ in 0..(w * h / 90) {
            let x = (rnd() as usize) % (w - 12);
            let y = (rnd() as usize) % (h * 85 / 100 - 14);
            let dark = y < h * 45 / 100;
            let cw = 1 + (rnd() as usize) % 2;
            let ch = 7 + (rnd() as usize) % 6;
            for yy in y..y + ch {
                for xx in x..x + cw {
                    let d = (yy * w + xx) * 3;
                    let c = if dark { 28 } else { 22 };
                    data[d] = c;
                    data[d + 1] = c;
                    data[d + 2] = c + 4;
                }
            }
        }
        // 照片块：平滑噪声
        for y in h / 3..h / 3 + 300 {
            for x in w - 420..w - 20 {
                let d = (y * w + x) * 3;
                let n = ((rnd() % 9) as i16) - 4;
                data[d] = (120i16 + n) as u8;
                data[d + 1] = (96i16 + n) as u8;
                data[d + 2] = (70i16 + n) as u8;
            }
        }
        // 图标：随机小色块
        for _ in 0..600 {
            let x = (rnd() as usize) % (w - 24);
            let y = (rnd() as usize) % (h - 24);
            let c = [rnd() as u8, (rnd() >> 8) as u8, (rnd() >> 16) as u8];
            for yy in y..y + 16 {
                for xx in x..x + 16 {
                    let d = (yy * w + xx) * 3;
                    data[d] = c[0];
                    data[d + 1] = c[1];
                    data[d + 2] = c[2];
                }
            }
        }
        RgbImage { width: w as u32, height: h as u32, data }
    }

    /// 本地基准（Linux 与 Windows 同为纯 Rust 路径，数量级可参考）：
    /// `cargo test --release bench_ -- --nocapture`
    #[test]
    fn bench_encode_realistic_1568x882() {
        let src = realistic(1568, 882);
        let mut t = std::time::Instant::now();
        let p_fast = encode_png(&src, true).unwrap();
        let t_fast = t.elapsed();
        t = std::time::Instant::now();
        let p_def = encode_png(&src, false).unwrap();
        let t_def = t.elapsed();
        t = std::time::Instant::now();
        let j = encode_jpeg(&src, 70).unwrap();
        let t_j = t.elapsed();
        eprintln!(
            "1568x882 真实感 | PNG fast {:?} {} B | PNG default {:?} {} B | JPEG q70 {:?} {} B",
            t_fast, p_fast.len(), t_def, p_def.len(), t_j, j.len()
        );
        let full = realistic(2560, 1440);
        let bgra = {
            let mut d = vec![0u8; 2560 * 1440 * 4];
            for i in 0..2560 * 1440 {
                d[i * 4] = full.data[i * 3 + 2];
                d[i * 4 + 1] = full.data[i * 3 + 1];
                d[i * 4 + 2] = full.data[i * 3];
                d[i * 4 + 3] = 255;
            }
            crate::scale::BgraImage { width: 2560, height: 1440, data: d }
        };
        t = std::time::Instant::now();
        let scaled = crate::scale::box_downscale(&bgra, crate::scale::compute_scale(2560, 1440, 1568)).unwrap();
        eprintln!("2560x1440→{}x{} 盒式降采样 {:?}", scaled.width, scaled.height, t.elapsed());
    }
}
