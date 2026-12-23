// simple-trim — TUI 侧：注册 /trim 与 /untrim。两者都不提交 prompt，因此不产生模型调用。
// 选中档位后只写状态文件，真正的裁剪发生在 server 侧的下一次请求。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { STATE_DIR, STATE_FILE, VERSION } from "./shared.js"

const LEVELS = [
  { value: "0", keep: 0, toolLine: 0, title: "keep 0 — 历史只留 user + 助手正文（最省，默认）" },
  { value: "1", keep: 1, toolLine: 0, title: "keep 1 — 最近一轮完整保留，更早的压掉" },
  { value: "2", keep: 2, toolLine: 0, title: "keep 2 — 最近两轮完整保留" },
  { value: "stub", keep: 0, toolLine: 80, title: "keep 0 + stub — 历史工具调用留一行" },
  { value: "off", keep: 0, toolLine: 0, title: "off — 恢复完整历史（同 /untrim）" },
]

function load() {
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

function save(data) {
  mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, STATE_FILE) // 原子替换，避免 server 读到半截 JSON
}

function current(api) {
  try {
    const route = api.ui.router.current()
    if (route && route.type === "session" && route.sessionID) return route.sessionID
  } catch {}
  try {
    const tabs = api.ui.tabs.list()
    const active = tabs.find((t) => t.active) || tabs[tabs.length - 1]
    if (active && active.sessionID) return active.sessionID
  } catch {}
  return undefined
}

function commands(api) {
  return [
    {
      id: "simple-trim.trim",
      title: "Trim context (cheap compact, no LLM)",
      description: "压缩发给模型的历史：丢弃工具调用/思考过程，不调用任何模型",
      category: "Session",
      slash: { name: "trim" },
      run: async () => {
        const sessionID = current(api)
        if (!sessionID) {
          api.ui.toast.show({ variant: "warning", title: "simple-trim", message: "需要先打开一个会话" })
          return
        }
        const data = load()
        const active = data[sessionID]

        const options = LEVELS.map((level) => ({
          value: level.value,
          title: level.title,
          description:
            active && active.enabled && String(active.keep ?? 0) === String(level.keep)
              ? "当前"
              : undefined,
          // 注意：顶层 onSelect 在 2.4.6 不触发，必须挂在 option 上
          onSelect: () => {
            try {
              const next = load()
              if (level.value === "off") delete next[sessionID]
              else next[sessionID] = { enabled: true, keep: level.keep, toolLine: level.toolLine, text: true, media: false, at: Date.now() }
              save(next)
              api.ui.toast.show({
                variant: level.value === "off" ? "info" : "success",
                title: "simple-trim",
                message:
                  level.value === "off"
                    ? "已恢复完整历史：下一次请求起生效"
                    : `已压缩：keep=${level.keep}${level.toolLine ? ` stub=${level.toolLine}` : ""}，下一次请求起生效`,
              })
            } catch (error) {
              api.ui.toast.show({ variant: "error", title: "simple-trim", message: `写入失败：${error}` })
            }
          },
        }))

        api.ui.dialog.select({ title: `压缩上下文 (v${VERSION})`, options })
      },
    },
    {
      id: "simple-trim.untrim",
      title: "Untrim context",
      description: "恢复完整历史（不调用模型）",
      category: "Session",
      slash: { name: "untrim" },
      run: async () => {
        const sessionID = current(api)
        if (!sessionID) {
          api.ui.toast.show({ variant: "warning", title: "simple-trim", message: "需要先打开一个会话" })
          return
        }
        const data = load()
        if (!data[sessionID]) {
          api.ui.toast.show({ variant: "info", title: "simple-trim", message: "当前会话本来就没压缩" })
          return
        }
        delete data[sessionID]
        save(data)
        api.ui.toast.show({ variant: "success", title: "simple-trim", message: "已恢复完整历史" })
      },
    },
  ]
}

export default {
  id: "simple-trim",
  async setup(api) {
    const dispose = api.keymap.layer(() => ({ mode: "global", commands: commands(api) }))
    return dispose
  },
}
