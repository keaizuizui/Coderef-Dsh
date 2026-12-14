#!/usr/bin/env bash
# 准备 pipeline.mjs 需要的 DSH_ROOT（宿主侧真插件管线）。
#
# 为什么需要它：`coderef-dsh/test/pipeline.mjs` 要 import 宿主的
# `cordis` 与 `dsh-agent-loop-testkit`，用来验证 guard 在**真** ToolExecutionPipeline
# 上的行为（拒绝、升级、注册），而不是本仓的替身。它要求的目录形状是：
#
#   $DSH_ROOT/packages/core/tools/node_modules/@deepseek-ai/{cordis,dsh-agent-loop-testkit}
#
# 本脚本只装这两个包，版本钉在 0.3.0-rc.1，不拉整个 harness 源码。
# 用法：
#   scripts/setup-dsh-030.sh                 # 默认装到 $HOME/.dsh-root-030
#   scripts/setup-dsh-030.sh /path/to/root   # 指定目录
#   DSH_ROOT=/path/to/root scripts/setup-dsh-030.sh
#
# 装完自检：
#   DSH_ROOT=<打印出来的目录> node coderef-dsh/test/pipeline.mjs
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${1:-${DSH_ROOT:-$HOME/.dsh-root-030}}"
TOOLS="$ROOT/packages/core/tools"

if ! command -v npm >/dev/null 2>&1; then
  echo "缺少 npm：先装 Node 24（dsh 0.3.0-rc.1 要求 ^24.22.3 或 >=26.13.1）" >&2
  exit 1
fi

mkdir -p "$TOOLS"
cat > "$TOOLS/package.json" <<'JSON'
{
  "name": "dsh-host-scaffold",
  "private": true,
  "description": "DSH_ROOT scaffold: only the host packages pipeline.mjs imports, pinned to 0.3.0-rc.1",
  "dependencies": {
    "@deepseek-ai/cordis": "~4.2.0",
    "@deepseek-ai/dsh-agent-loop-testkit": "0.3.0-rc.1"
  }
}
JSON

echo "==> 安装宿主包到 $TOOLS（cordis ~4.2.0 + testkit 0.3.0-rc.1）"
( cd "$TOOLS" && npm install --no-audit --no-fund )

check_path="$TOOLS/node_modules/@deepseek-ai/cordis/lib/index.js"
if [ ! -f "$check_path" ]; then
  echo "安装后仍找不到 $check_path —— pipeline.mjs 会跳过；请检查 npm 网络/镜像。" >&2
  exit 1
fi

cat <<EOF

DSH_ROOT 已就绪：

  export DSH_ROOT=$ROOT
  node $HERE/coderef-dsh/test/pipeline.mjs

说明：
  - 这份 DSH_ROOT 只服务主机侧管线测试，不是完整的 dsh 源码 checkout；
    真 GUI 用的是 scripts/setup-dev-env.sh 装的 dsh 0.3.0-rc.1。
  - 升级宿主版本时把本脚本里的 0.3.0-rc.1 / ~4.2.0 一起改，再重跑。
EOF
