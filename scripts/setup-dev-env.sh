#!/usr/bin/env bash
# 一键准备 CodeRef 6.X 的开发/真 GUI 环境。
#
# 做四件事（都可重复执行，已存在就复用）：
#   1. 建 Python venv，装 coderef-ai/requirements.txt
#   2. 装 dsh 0.3.0-rc.1（Node 24 必须）
#   3. 建/更新一个 dsh profile：装 coderef-dsh、coderef-ui，并补上
#      @deepseek-ai/dsh-web-app bundle —— 缺这一层时 `dsh web` 会静默挂起
#   4. 起 web 并**验证真的监听**，打印带 token 的地址
#
# 用法：
#   scripts/setup-dev-env.sh                # 默认 $HOME/.coderef-dsh-dev，端口 3089
#   WORKDIR=/tmp/cr PORT=3090 PROJECT_ROOT=/path/to/project scripts/setup-dev-env.sh
#
# 可用环境变量：
#   WORKDIR      依赖与 venv 的落点（默认 $HOME/.coderef-dsh-dev）
#   PORT         web 端口（默认 3089）
#   PROFILE      dsh profile 名（默认 clean；profile 存在 $HOME/.dsh/profiles/<name>）
#   PROJECT_ROOT 被观察的项目根（默认 $WORKDIR/project，会建一个空目录）
#   DSH_VERSION  宿主版本（默认 0.3.0-rc.1）
#   NO_START=1   只准备不启动
#
# 说明：
#   - 内核与 dsh 都不进本仓：本脚本只写 $WORKDIR 和 $HOME/.dsh。
#   - 模型 provider 不代配：需要真 key 或自带 stub adapter；脚本最后会提示。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKDIR="${WORKDIR:-$HOME/.coderef-dsh-dev}"
PORT="${PORT:-3089}"
PROFILE="${PROFILE:-clean}"
PROJECT_ROOT="${PROJECT_ROOT:-$WORKDIR/project}"
DSH_VERSION="${DSH_VERSION:-0.3.0-rc.1}"
VENV="$WORKDIR/venv"
DSH_DIR="$WORKDIR/dsh"
DSH_BIN="$DSH_DIR/node_modules/.bin/dsh"
KERNEL_HOME="$HERE/coderef-ai"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\n[失败] %s\n' "$*" >&2; exit 1; }

# ── 0. 前置检查 ────────────────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "缺少 node。dsh 0.3.0-rc.1 要求 ^24.22.3 或 >=26.13.1"
command -v npm  >/dev/null 2>&1 || die "缺少 npm"
command -v python3 >/dev/null 2>&1 || die "缺少 python3（3.10+）"
node -e '
const v = process.versions.node.split(".").map(Number)
const ok = (v[0] === 24 && (v[1] > 22 || (v[1] === 22 && v[2] >= 3))) || v[0] >= 26
if (!ok) { console.error(`node ${process.versions.node} 不满足 ^24.22.3 || >=26.13.1`); process.exit(1) }
' || die "Node 版本不满足 dsh 0.3.0-rc.1 的 engines"

mkdir -p "$WORKDIR" "$PROJECT_ROOT"
[ -f "$PROJECT_ROOT/intent" ] || mkdir -p "$PROJECT_ROOT/intent"

# ── 1. 内核 venv ───────────────────────────────────────────────────────────
say "1/4 内核 venv：$VENV"
if [ ! -x "$VENV/bin/python" ]; then
  python3 -m venv "$VENV"
fi
"$VENV/bin/python" -m pip install -q --upgrade pip
"$VENV/bin/pip" install -q -r "$HERE/coderef-ai/requirements.txt"
"$VENV/bin/python" - <<'PY' || die "内核依赖装完却 import 失败"
import openai, httpx, numpy, yaml, loguru, packaging, requests  # noqa: F401
print("内核依赖 OK")
PY

# ── 2. dsh 0.3.0-rc.1 ──────────────────────────────────────────────────────
say "2/4 dsh $DSH_VERSION：$DSH_DIR"
if [ ! -x "$DSH_BIN" ]; then
  mkdir -p "$DSH_DIR"
  ( cd "$DSH_DIR" && npm init -y >/dev/null && npm install --no-audit --no-fund "@deepseek-ai/dsh@$DSH_VERSION" )
fi
"$DSH_BIN" --version

# ── 3. profile：装插件 + 补 web-app bundle ─────────────────────────────────
say "3/4 profile '$PROFILE'：装 coderef-dsh / coderef-ui / dsh-web-app"
# 关键：@deepseek-ai/dsh-web-app 必须是一个 profile layer。
# 只 add 本地两个包时，全新 profile 缺这一层，`dsh web` 不报错也不监听（静默挂起）。
"$DSH_BIN" plugin --profile "$PROFILE" add \
  "file:$HERE/coderef-dsh" \
  "file:$HERE/coderef-ui" \
  "file:$DSH_DIR/node_modules/@deepseek-ai/dsh-web-app"

PROFILE_DIR="$HOME/.dsh/profiles/$PROFILE"
export CODEREF_PYTHON="$VENV/bin/python"
export CODEREF_HOME="$KERNEL_HOME"

# coderef-dsh 没有 dsh.bundle，`plugin add` 只装依赖、不成为 profile layer，
# 必须靠 cordis.patch.yml 的 insert 挂上去；项目根也在这里给。
PATCH="$PROFILE_DIR/cordis.patch.yml"
if [ -f "$PATCH" ] && grep -q 'coderef-dsh' "$PATCH"; then
  say "保留已有 $PATCH（已含 coderef-dsh 配置）"
else
  cat > "$PATCH" <<EOF
# 由 scripts/setup-dev-env.sh 生成：挂载 coderef-dsh 并指定项目根。
- insert:
    - id: coderef-dsh
      name: 'coderef-dsh'
      config:
        projectRoot: $PROJECT_ROOT
        intentDir: $PROJECT_ROOT/intent
EOF
  say "写入 $PATCH"
fi

if [ "${NO_START:-0}" = "1" ]; then
  cat <<EOF

准备完成（未启动）。启动方式：

  HOME=$HOME CODEREF_PYTHON=$CODEREF_PYTHON CODEREF_HOME=$CODEREF_HOME \\
    $DSH_BIN --profile $PROFILE --no-open --port $PORT

注意：还需要一个模型 provider（真 key 或 stub adapter），否则能开页面、不能对话。
EOF
  exit 0
fi

# ── 4. 启动并验证真的监听 ──────────────────────────────────────────────────
say "4/4 启动 web 并验证（端口 $PORT）"
LOG="$WORKDIR/web.log"
: > "$LOG"
CODEREF_PYTHON="$CODEREF_PYTHON" CODEREF_HOME="$CODEREF_HOME" \
  "$DSH_BIN" --profile "$PROFILE" --no-open --port "$PORT" > "$LOG" 2>&1 &
PID=$!
echo "$PID" > "$WORKDIR/web.pid"

for _ in $(seq 1 60); do
  if grep -q 'dsh web: http' "$LOG"; then break; fi
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "--- 日志 ---"; tail -20 "$LOG" || true
    die "dsh 进程已退出，见上面的日志"
  fi
  sleep 1
done

if ! grep -q 'dsh web: http' "$LOG"; then
  kill "$PID" 2>/dev/null || true
  echo "--- 日志（前 20 行）---"; head -20 "$LOG" || true
  die "60 秒内没有出现 'dsh web: http'（静默挂起）。先确认 profile bundles 里含 @deepseek-ai/dsh-web-app：$PROFILE_DIR/package.json"
fi

URL="$(grep -o 'http://[^ ]*' "$LOG" | head -1)"
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$URL" || true)"
# 2xx 直接可用；3xx 是宿主把 / 重定向到静态入口，同样说明「真的在服务」。
# 401/404/5xx 才说明 token 或 bundle 有问题。
case "$CODE" in
  2*|3*) ;;
  *)
    kill "$PID" 2>/dev/null || true
    die "web 已打印地址但首页返回 $CODE：$URL"
    ;;
esac

cat <<EOF

环境已就绪：

  URL           $URL
  PID           $PID（停止：kill $PID）
  日志          $LOG
  CODEREF_PYTHON  $CODEREF_PYTHON
  CODEREF_HOME    $CODEREF_HOME
  PROJECT_ROOT    $PROJECT_ROOT
  profile         $PROFILE（$PROFILE_DIR）

还剩一步需要你自己配：模型 provider（真 key 或 stub adapter）。
没有 provider 时页面能开，但对话发不出去。
EOF
