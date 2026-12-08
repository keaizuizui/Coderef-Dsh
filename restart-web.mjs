#!/usr/bin/env node
/**
 * 重启本机 dsh web：停旧实例 → 起新实例。
 *
 * ── 为什么这里只能用强制终止（别再去试"优雅关闭"）──
 *
 * Windows 的 `taskkill`（不带 /F）对**控制台进程**无效，实测报：
 *   「无法终止 PID n 的进程。原因: 只能强制终止这个进程(带 /F 选项)。」
 *
 * 这不是 Git Bash 的路径转换问题（那个是另一只坑：`/PID` 会被改写成
 * `D:/.../PortableGit/PID`，对策是在 Node 里 spawn 参数数组 + 绝对 exe 路径）。
 * 根本原因是 Windows 没有 POSIX SIGTERM：没有窗口的进程收不到 WM_CLOSE，
 * 系统只允许硬杀。dsh 侧的 SIGTERM 处理器（profile-boot.ts:317-320，
 * 收到后 exit 0）在 Windows 上**根本不会被触发**。
 *
 * 结论：Windows 下"重启"必然在日志里留下一次退出。
 * 本脚本能做的是**让它可辨识**——统一日志前缀、明确写出是谁重启的、
 * 以及在重启前确认端口确实空了，避免新实例撞端口导致的真故障。
 *
 * 用法：
 *   node mods/restart-web.mjs            # 停旧 + 启动新的（前台跟随）
 *   node mods/restart-web.mjs --detach   # 同上，但启动后立即返回
 *   node mods/restart-web.mjs --stop     # 只停
 *   node mods/restart-web.mjs --check    # 只看状态
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const PORT = Number(process.env.DSH_PORT ?? 3080)
const NODE = process.env.DSH_NODE ?? 'D:/Tools/node/node.exe'

const args = new Set(process.argv.slice(2))
const CHECK_ONLY = args.has('--check')
const STOP_ONLY = args.has('--stop')
const DETACH = args.has('--detach')

/** system32 下的 exe 绝对路径：PATH 里可能有被包装的版本。 */
function systemExe(name) {
  return join(process.env.SystemRoot ?? 'C:/Windows', 'System32', name)
}

/**
 * 调系统命令。参数走数组、不经 shell，避开 Git Bash 对 `/PID` 的路径转换。
 * （cmd.exe 与 MSYS2 的转换只发生在 shell 命令行解析阶段，spawn 参数数组不经过它。）
 */
function runExe(exe, argv) {
  return spawnSync(exe, argv, {
    encoding: 'utf8',
    windowsHide: true,
    cwd: process.env.SystemRoot ?? 'C:/Windows',
  })
}

/** 端口上监听的 PID；没有则 null。 */
function listeningPid() {
  const result = runExe(systemExe('netstat.exe'), ['-ano', '-p', 'TCP'])
  if (result.status !== 0) return null
  for (const line of String(result.stdout ?? '').split('\n')) {
    if (!line.includes(`:${PORT}`) || !line.includes('LISTENING')) continue
    const pid = Number(line.trim().split(/\s+/).pop())
    if (Number.isFinite(pid) && pid > 0) return pid
  }
  return null
}

/** 等端口释放，最多 timeoutMs。 */
async function waitFree(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (listeningPid() === null) return true
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return listeningPid() === null
}

/** 终止进程。Windows 下只有 /F 有效，见文件头注释。 */
function killPid(pid) {
  return runExe(systemExe('taskkill.exe'), ['/PID', String(pid), '/F'])
}

const pid = listeningPid()

if (CHECK_ONLY) {
  console.log(pid === null ? `端口 ${PORT} 无监听` : `端口 ${PORT} 由 PID ${pid} 监听`)
  process.exit(0)
}

if (pid === null) {
  console.log(`端口 ${PORT} 无监听，无需停止。`)
} else {
  const result = killPid(pid)
  if (result.status === 0) {
    console.log(`[restart-web] 已停止旧实例 PID ${pid}（Windows 下为强制终止，日志会显示一次非 0 退出，属预期）`)
  } else {
    // 杀不掉就查清楚：可能根本不是我们能动的进程
    const why = String(result.stderr ?? '').trim().replace(/\n/g, ' ')
    console.error(`[restart-web] 停止 PID ${pid} 失败：${why}`)
    console.error('[restart-web] 该进程可能不属于当前用户。放弃重启，不猜也不硬来。')
    process.exit(1)
  }
  if (!await waitFree(10_000)) {
    console.error(`[restart-web] 终止后 10 秒端口仍被占用，放弃启动。`)
    process.exit(1)
  }
}

if (STOP_ONLY) process.exit(0)

if (listeningPid() !== null) {
  console.error(`[restart-web] 端口 ${PORT} 仍被占用，放弃启动。用 --check 看是谁。`)
  process.exit(1)
}

const bin = join(REPO, 'apps/cli/src/bin.ts')
if (!existsSync(bin)) {
  console.error(`[restart-web] 找不到入口：${bin}`)
  process.exit(1)
}

console.log('[restart-web] 启动 dsh web --no-open …')
const child = spawn(NODE, ['--import', 'tsx/esm', bin, 'web', '--no-open'], {
  cwd: REPO,
  stdio: DETACH ? 'ignore' : 'inherit',
  detached: DETACH,
  env: { ...process.env, PATH: `${dirname(NODE).replace(/\\/g, '/')}:${process.env.PATH ?? ''}` },
})

if (DETACH) {
  console.log(`[restart-web] 已在后台启动（PID ${child.pid}），用 --check 确认端口`)
  child.unref()
  process.exit(0)
}

child.on('exit', code => { process.exitCode = code ?? 0 })
