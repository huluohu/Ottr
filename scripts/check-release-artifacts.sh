#!/usr/bin/env bash
# 发布产物泄漏检查（包 A：终端输入埋点与应用内测试驱动，2026-12-14）。
#
# 检查构建产物里是否残留测量驱动：前端 dist 里出现驱动标记字符串，或 Rust
# release 二进制里出现同一标记，即判失败（非零退出）。驱动代码在默认构建
# 里应整段不进产物：前端由 Vite 桩替换机制裁掉（死分支里的动态 import 仍会
# 被打包器分配 chunk，不能靠 tree-shaking，见 vite.config.ts
# driverStubInDefaultBuild），Rust 由 input-trace-driver feature 的 cfg 裁剪；
# 本脚本是最后一道闸。
#
# 用法：
#   scripts/check-release-artifacts.sh <dist 目录> [<Rust 二进制>...]
#   scripts/check-release-artifacts.sh dist desktop/target/release/ottr
#
# CI 挂点：spike.yml（PR 门，默认构建）与 release.yml（tag 构建，上传产物
# 之前）各跑一次；证据（开着开关的构建必须被本脚本拦下）见 PR 描述。
set -euo pipefail

MARKER="OTTR-INPUT-TRACE-DRIVER-V1"

if [ $# -lt 1 ]; then
  echo "用法: scripts/check-release-artifacts.sh <dist 目录> [<Rust 二进制>...]" >&2
  exit 2
fi

DIST_DIR="$1"
shift
BINARIES=("$@")

fail() {
  printf '\033[1;31m✗ 发布产物泄漏检查失败: %s\033[0m\n' "$1" >&2
  exit 1
}

if [ ! -d "$DIST_DIR" ]; then
  echo "dist 目录不存在 ($DIST_DIR)：前端构建未执行？" >&2
  exit 2
fi

# 前端产物：驱动标记字符串不得出现（js/css/html 都查；标记在 testDriver.ts
# 与 driver.rs 中定义，默认构建二者都不进产物）。
if grep -rqF "$MARKER" "$DIST_DIR"; then
  hits=$(grep -rlF "$MARKER" "$DIST_DIR" | tr '\n' ' ')
  fail "dist 中出现驱动标记（泄漏进发布构建）：$hits"
fi
echo "✓ dist 检查通过：未发现驱动标记 ($DIST_DIR)"

# Rust 二进制：默认 feature 集不编译 driver 模块，二进制里不应有标记；
# macOS 的 Mach-O 对字符串段可直接 grep，Windows PE / Linux ELF 同样适用。
for bin in ${BINARIES[@]+"${BINARIES[@]}"}; do
  if [ ! -f "$bin" ]; then
    echo "跳过不存在的二进制: $bin" >&2
    continue
  fi
  if grep -qF "$MARKER" "$bin"; then
    fail "二进制中出现驱动标记（input-trace-driver feature 混进发布构建）：$bin"
  fi
  echo "✓ 二进制检查通过：$bin"
done

echo "✓ 发布产物泄漏检查全部通过"
