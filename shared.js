import { appendFileSync, mkdirSync, statSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

export const VERSION = "2.0.0"

export const STATE_DIR = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "simple-trim")
export const STATE_FILE = join(STATE_DIR, "armed.json")
export const TRACE_FILE = join(STATE_DIR, "trace.log")
export const BACKUP_DIR = join(STATE_DIR, "backups")

// 无条件落盘，不依赖 SIMPLE_TRIM_LOG 或服务进程的环境变量；SIMPLE_TRIM_TRACE=0 可关闭。
// 用途：确认 server 半边有没有被加载、hook 有没有真的跑、裁掉了多少。
export function trace(line) {
  if (process.env.SIMPLE_TRIM_TRACE === "0") return
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    try {
      if (statSync(TRACE_FILE).size > 256 * 1024) writeFileSync(TRACE_FILE, "")
    } catch {}
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} pid=${process.pid} ${line}\n`)
  } catch {}
}

// server 侧每个请求都会读，用 mtime 缓存，避免反复解析
let cached = { mtime: -1, data: {} }

export function readArmed() {
  try {
    const mtime = statSync(STATE_FILE).mtimeMs
    if (mtime !== cached.mtime) {
      cached = { mtime, data: JSON.parse(readFileSync(STATE_FILE, "utf8")) }
    }
    return cached.data
  } catch {
    cached = { mtime: -1, data: {} }
    return {}
  }
}

// 写状态后让缓存失效（同一进程内立即生效，不必等 mtime 粒度）
export function invalidateArmed() {
  cached = { mtime: -1, data: {} }
}

export function sessionState(mapping, sessionID) {
  if (!sessionID) return undefined
  const entry = mapping[sessionID]
  if (!entry || entry.enabled === false) return undefined
  return entry
}
