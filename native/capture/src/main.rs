//! secagent-capture —— SecAgent computer-use 的原生截图 sidecar。
//!
//! 形态：常驻子进程，stdin 收请求（JSON 行 + 可选二进制输入），stdout 回二进制帧。
//! 由插件 driver/capture-sidecar.mjs 按需拉起；空闲 3 分钟自退，不留孤儿进程。
//! 任何失败（启动失败/崩溃/超时/协议错）插件都自动回退旧 JS 链路——本进程只做加速，
//! 不是功能正确性的单点。
//!
//! 协议与命令说明见 protocol.rs / commands.rs。

mod capture;
#[cfg(windows)]
mod capture_win;
mod commands;
mod encode;
mod protocol;
mod scale;

use std::io::BufReader;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 空闲自退：宿主崩溃或忘记 close 时不残留进程。
const IDLE_EXIT_MS: i64 = 180_000;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn main() {
    capture::init_process_dpi_awareness();

    let last_activity = Arc::new(AtomicI64::new(now_ms()));
    {
        let last = last_activity.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5));
            if now_ms() - last.load(Ordering::Relaxed) > IDLE_EXIT_MS {
                std::process::exit(0);
            }
        });
    }

    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    loop {
        last_activity.store(now_ms(), Ordering::Relaxed);
        let req = match protocol::read_request(&mut reader) {
            Ok(Some(r)) => r,
            Ok(None) => break, // EOF：宿主关闭了管道，正常退出
            Err(e) => {
                eprintln!("secagent-capture: {e}");
                let _ = protocol::write_response(&mut out, &protocol::err_header(0, &format!("请求解析失败：{e}")), &[]);
                break;
            }
        };
        let (header, payloads) = commands::handle(&req);
        if protocol::write_response(&mut out, &header, &payloads).is_err() {
            break; // 宿主已关闭 stdout
        }
    }
}
