//! 屏幕捕获——平台分派。真实实现见 capture_win.rs（仅 Windows 编译）。
//!
//! 坐标契约与 JS 链路（win-driver.mjs #capture）逐项对齐：
//!   - 缺省截整个虚拟屏：原点 (SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN)，尺寸 (SM_CX/CYVIRTUALSCREEN)
//!   - display=index 时截该显示器 rcMonitor（EnumDisplayMonitors 回调顺序 = index）
//!   - 线程/进程 Per-Monitor-V2 DPI 感知 → 物理像素
//!   - 输出 top-down BGRA（32bpp），原点随结果返回供坐标归一

use crate::scale::BgraImage;

#[derive(Debug, Clone, Copy, Default)]
pub struct CaptureSpec {
    /// displays() 的 index；None = 整个虚拟屏
    pub display: Option<u32>,
}

#[derive(Debug)]
pub struct Captured {
    pub bgra: BgraImage,
    pub origin_x: i32,
    pub origin_y: i32,
}

#[cfg(windows)]
pub fn capture(spec: CaptureSpec) -> Result<Captured, String> {
    crate::capture_win::capture(spec)
}

#[cfg(windows)]
pub fn init_process_dpi_awareness() {
    crate::capture_win::init_process_dpi_awareness();
}

#[cfg(not(windows))]
pub fn capture(_spec: CaptureSpec) -> Result<Captured, String> {
    Err("屏幕捕获仅 Windows 可用".into())
}

#[cfg(not(windows))]
pub fn init_process_dpi_awareness() {}
