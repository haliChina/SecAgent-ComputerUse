#!/bin/bash
# 交叉构建 SecAgent 原生截图 sidecar：Linux 宿主 → x86_64-pc-windows-gnu。
#
# 何时用：没有 GitHub 凭证触发 CI（native-capture.yml）时的本地产出路径。
# 原理：Rust 自带的 lld 做链接器（标准 ld 语义）+ 工作区内解出的 Debian mingw-w64 /
# GCC 运行库（无 mingw-gcc、无 rust-mingw 组件也能链）。
#
# 用法：bash xbuild_windows_sidecar.sh <rustupHome> <cargoHome> <mingwLibRoot> <repoRoot> [outExe]
#   mingwLibRoot：含 usr/x86_64-w64-mingw32/lib 与 usr/lib/gcc/x86_64-w64-mingw32/<ver> 的根目录
#   outExe 缺省 = <repoRoot>/native/bin/secagent-capture.exe
set -euo pipefail

RUSTUP_HOME="${1:?rustupHome}"
CARGO_HOME="${2:?cargoHome}"
MINGW="${3:?mingwLibRoot}"
REPO="${4:?repoRoot}"
OUT="${5:-$REPO/native/bin/secagent-capture.exe}"

export RUSTUP_HOME CARGO_HOME
export PATH="$CARGO_HOME/bin:$PATH"
export CARGO_INCREMENTAL=0

LLD="$(find "$RUSTUP_HOME/toolchains" -path '*x86_64-unknown-linux-gnu/bin/gcc-ld/ld.lld' | head -1)"
[ -x "$LLD" ] || { echo "找不到 Rust 自带的 ld.lld（$RUSTUP_HOME/toolchains）" >&2; exit 2; }
GCCRT="$(find "$MINGW/usr/lib/gcc/x86_64-w64-mingw32" -mindepth 1 -maxdepth 1 -type d -name '*win32' | head -1)"
[ -d "$GCCRT" ] || { echo "找不到 GCC 运行库目录（libgcc.a）" >&2; exit 2; }
for f in libmsvcrt.a libmingw32.a libmingwex.a libsynchronization.a libpthread.a; do
  [ -f "$MINGW/usr/x86_64-w64-mingw32/lib/$f" ] || { echo "缺少 $f" >&2; exit 2; }
done

# flavor=ld 而非 ld.lld：rustc 对 lld flavor 会传 `-flavor gnu`，而工具链自带的 ld.lld
# 是单驱动二进制（按 -m i386pep 自行切 MinGW 模式），不认该参数。ld flavor 参数相同但不带它。
# -Clink-self-contained=yes：让 rustc 按自包含方式附加 crt2.o（取 sysroot 的 self-contained 目录）
# 与 mingw 运行库参数；实际库文件由 -L 指到工作区的 mingw 目录解析。
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="$LLD"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS="-Clinker-flavor=ld -Clink-self-contained=yes -Clink-arg=-L$MINGW/usr/x86_64-w64-mingw32/lib -Clink-arg=-L$GCCRT"
# link-self-contained 在部分版本是 unstable 选项；允许在 stable 上使用（仅影响本次本地构建）
export RUSTC_BOOTSTRAP=1

cd "$REPO/native/capture"
cargo build --release --locked --target x86_64-pc-windows-gnu

mkdir -p "$(dirname "$OUT")"
cp target/x86_64-pc-windows-gnu/release/secagent-capture.exe "$OUT"
echo "已产出：$OUT（$(stat -c %s "$OUT") B）"
