//! Windows 真实捕获：手写 Win32 绑定（user32 + gdi32），不依赖 `windows` crate。
//!
//! 只声明本模块用到的 12 个函数——签名按 Win32 文档手写，`cargo check --target
//! x86_64-pc-windows-gnu` 校验类型；真正的运行验证在用户 Windows 实机
//! （sidecar 失败时插件自动回退旧 JS 链路，不影响功能）。
#![allow(non_snake_case, non_camel_case_types, clippy::missing_safety_doc)]

use std::ffi::c_void;

use crate::capture::{Captured, CaptureSpec};
use crate::scale::BgraImage;

type HDC = *mut c_void;
type HBITMAP = *mut c_void;
type HGDIOBJ = *mut c_void;
type HMONITOR = *mut c_void;
type HWND = *mut c_void;
type LPARAM = isize;
type BOOL = i32;

const SM_XVIRTUALSCREEN: i32 = 76;
const SM_YVIRTUALSCREEN: i32 = 77;
const SM_CXVIRTUALSCREEN: i32 = 78;
const SM_CYVIRTUALSCREEN: i32 = 79;
const SRCCOPY: u32 = 0x00CC0020;
const DIB_RGB_COLORS: u32 = 0;
const BI_RGB: u32 = 0;

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct RECT {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct RGBQUAD {
    rgbBlue: u8,
    rgbGreen: u8,
    rgbRed: u8,
    rgbReserved: u8,
}

#[repr(C)]
#[derive(Default)]
struct BITMAPINFOHEADER {
    biSize: u32,
    biWidth: i32,
    biHeight: i32,
    biPlanes: u16,
    biBitCount: u16,
    biCompression: u32,
    biSizeImage: u32,
    biXPelsPerMeter: i32,
    biYPelsPerMeter: i32,
    biClrUsed: u32,
    biClrImportant: u32,
}

#[repr(C)]
struct BITMAPINFO {
    bmiHeader: BITMAPINFOHEADER,
    bmiColors: [RGBQUAD; 1],
}

#[repr(C)]
struct MONITORINFO {
    cbSize: u32,
    rcMonitor: RECT,
    rcWork: RECT,
    dwFlags: u32,
}

type MONITORENUMPROC = Option<unsafe extern "system" fn(HMONITOR, HDC, *mut RECT, LPARAM) -> BOOL>;

#[link(name = "user32")]
extern "system" {
    fn GetDC(hwnd: HWND) -> HDC;
    fn ReleaseDC(hwnd: HWND, hdc: HDC) -> i32;
    fn GetSystemMetrics(nIndex: i32) -> i32;
    fn EnumDisplayMonitors(hdc: HDC, lprcClip: *const RECT, lpfnEnum: MONITORENUMPROC, dwData: LPARAM) -> BOOL;
    fn GetMonitorInfoW(hMonitor: HMONITOR, lpmi: *mut MONITORINFO) -> BOOL;
    /// Win10 1703+（user32）。更老系统上进程无法加载 → 插件回退 JS 链路。
    fn SetProcessDpiAwarenessContext(value: *mut c_void) -> BOOL;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: HDC) -> HDC;
    fn CreateCompatibleBitmap(hdc: HDC, nWidth: i32, nHeight: i32) -> HBITMAP;
    fn SelectObject(hdc: HDC, hgdiobj: HGDIOBJ) -> HGDIOBJ;
    fn BitBlt(hdcDest: HDC, x: i32, y: i32, nWidth: i32, nHeight: i32, hdcSrc: HDC, x1: i32, y1: i32, dwRop: u32) -> BOOL;
    fn GetDIBits(hdc: HDC, hbm: HBITMAP, start: u32, cLines: u32, lpBits: *mut c_void, lpbmi: *mut BITMAPINFO, usage: u32) -> i32;
    fn DeleteObject(ho: HGDIOBJ) -> BOOL;
    fn DeleteDC(hdc: HDC) -> BOOL;
}

/// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4
pub fn init_process_dpi_awareness() {
    unsafe {
        // 已设置过会返回 0——无害；失败时退化为系统默认感知（主屏 DPI）。
        SetProcessDpiAwarenessContext((-4isize) as *mut c_void);
    }
}

unsafe extern "system" fn enum_monitor_proc(hmon: HMONITOR, _hdc: HDC, _rect: *mut RECT, data: LPARAM) -> BOOL {
    let out = &mut *(data as *mut Vec<RECT>);
    let mut mi: MONITORINFO = std::mem::zeroed();
    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(hmon, &mut mi) != 0 {
        out.push(mi.rcMonitor);
    }
    1 // 继续枚举
}

/// EnumDisplayMonitors 回调顺序的 rcMonitor 列表——与 JS displays() 的 index 完全一致。
fn list_monitor_rects() -> Vec<RECT> {
    let mut rects: Vec<RECT> = Vec::new();
    unsafe {
        let data = &mut rects as *mut Vec<RECT> as LPARAM;
        EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(enum_monitor_proc), data);
    }
    rects
}

/// RAII：任意失败路径都释放 GDI 资源（JS 链路用 finally，这里用 Drop）。
struct GdiGuard {
    screen_dc: HDC,
    mem_dc: HDC,
    bitmap: HBITMAP,
    old_bitmap: HGDIOBJ,
}

impl Drop for GdiGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.mem_dc.is_null() && !self.old_bitmap.is_null() {
                SelectObject(self.mem_dc, self.old_bitmap);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.mem_dc.is_null() {
                DeleteDC(self.mem_dc);
            }
            if !self.screen_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), self.screen_dc);
            }
        }
    }
}

pub fn capture(spec: CaptureSpec) -> Result<Captured, String> {
    let mut origin_x;
    let mut origin_y;
    let mut width;
    let mut height;
    unsafe {
        origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    }
    if let Some(index) = spec.display {
        let rects = list_monitor_rects();
        let target = rects.get(index as usize).ok_or_else(|| {
            format!("没有索引为 {index} 的显示器（现有 {} 个）", rects.len())
        })?;
        origin_x = target.left;
        origin_y = target.top;
        width = target.right - target.left;
        height = target.bottom - target.top;
    }
    if width <= 0 || height <= 0 {
        return Err(format!("无法获取屏幕尺寸（{width}x{height}）"));
    }

    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("GetDC 失败".into());
        }
        let mut guard = GdiGuard { screen_dc, mem_dc: std::ptr::null_mut(), bitmap: std::ptr::null_mut(), old_bitmap: std::ptr::null_mut() };

        guard.mem_dc = CreateCompatibleDC(screen_dc);
        if guard.mem_dc.is_null() {
            return Err("CreateCompatibleDC 失败".into());
        }
        guard.bitmap = CreateCompatibleBitmap(screen_dc, width, height);
        if guard.bitmap.is_null() {
            return Err("CreateCompatibleBitmap 失败".into());
        }
        guard.old_bitmap = SelectObject(guard.mem_dc, guard.bitmap);
        if BitBlt(guard.mem_dc, 0, 0, width, height, screen_dc, origin_x, origin_y, SRCCOPY) == 0 {
            return Err("BitBlt 失败".into());
        }

        // 负高度 = top-down DIB（与 JS allocBitmapInfo 的 biHeight:-h 一致）。
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            bmiColors: [RGBQUAD::default()],
        };
        let mut bgra = vec![0u8; width as usize * height as usize * 4];
        let scanned = GetDIBits(guard.mem_dc, guard.bitmap, 0, height as u32, bgra.as_mut_ptr() as *mut c_void, &mut bi, DIB_RGB_COLORS);
        if scanned == 0 {
            return Err("GetDIBits 未返回扫描行".into());
        }

        Ok(Captured { bgra: BgraImage { width: width as u32, height: height as u32, data: bgra }, origin_x, origin_y })
        // guard 在此释放全部 GDI 资源
    }
}
