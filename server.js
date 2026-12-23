// simple-trim — server 侧：只有在 TUI 里执行过 /trim 的会话，才压缩出站请求。
// 原则：这个 hook 永远不能抛异常。任何内部错误都 fail-open（保持原样）并写 trace。
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { readArmed, sessionState, STATE_DIR, STATE_FILE, trace, VERSION } from "./shared.js"

const DROP = new Set(["tool-call", "reasoning"])

// Web 端没有 TUI 的对话框，/trim 用参数选档位：/trim [0|1|2|stub|off]
function parseTrimArg(text) {
  const arg = String(text ?? "").trim().toLowerCase()
  if (arg === "" || arg === "0" || arg === "keep0") return { enabled: true, keep: 0, toolLine: 0, text: true, media: false }
  if (arg === "1" || arg === "keep1") return { enabled: true, keep: 1, toolLine: 0, text: true, media: false }
  if (arg === "2" || arg === "keep2") return { enabled: true, keep: 2, toolLine: 0, text: true, media: false }
  if (arg === "stub") return { enabled: true, keep: 0, toolLine: 80, text: true, media: false }
  if (arg === "off" || arg === "untrim") return null
  return undefined
}

function saveArmed(data) {
  mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, STATE_FILE)
}

// 命令的返回值不会展示给用户（TUI / Web 都只忽略返回、出错才弹 toast）。
// 用 session.synthetic 往当前会话塞一条系统提示，resume:false 不触发模型请求。
async function notify(ctx, sessionID, message) {
  trace(`notify session=${sessionID} ${message}`)
  try {
    if (!sessionID || typeof ctx?.session?.synthetic !== "function") return
    await ctx.session.synthetic({
      sessionID,
      text: `[simple-trim] ${message}`,
      description: message,
      metadata: { source: "simple-trim" },
      resume: false,
    })
  } catch (error) {
    trace(`notify error session=${sessionID} ${error?.stack || error}`)
  }
}

function opts(ctx) {
  const o = ctx?.options || {}
  const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k])
  const num = (v, d) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? d : Number(v))
  const bool = (v, d) => (v === undefined || v === null || v === "" ? d : typeof v === "boolean" ? v : !(v === 0 || v === "0" || v === "false" || v === "off"))
  return {
    keep: Math.max(0, num(o.keep ?? env("SIMPLE_TRIM_KEEP", undefined), 0)),
    toolLine: Math.max(0, num(o.toolLine ?? env("SIMPLE_TRIM_TOOL_LINE", undefined), 0)),
    text: bool(o.text ?? env("SIMPLE_TRIM_TEXT", undefined), true),
    media: bool(o.media ?? env("SIMPLE_TRIM_MEDIA", undefined), false),
  }
}

const contentOf = (m) => (Array.isArray(m?.content) ? m.content : typeof m?.content === "string" ? [{ type: "text", text: m.content }] : [])

/** 粗略字符数，仅用于 trace 对比，不做 token 估算。必须把工具结果算进去，那才是大头。 */
const size = (value) => {
  try {
    if (typeof value === "string") return value.length
    if (value === undefined || value === null) return 0
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

function chars(messages) {
  let n = 0
  for (const m of messages || []) {
    const content = m?.content
    if (typeof content === "string") { n += content.length; continue }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part?.text === "string") n += part.text.length
      else if (part?.type === "tool-call") n += size(part.input ?? {})
      else if (part?.type === "tool-result") n += size(part.result ?? part.output ?? part.value)
      else if (part?.type === "media") n += size(part.media?.source?.data)
    }
  }
  return n
}

function stub(part, max) {
  let args = ""
  try { args = JSON.stringify(part.input) } catch {}
  if (!args || args === "{}" || args === "null") args = ""
  const line = `[tool] ${part.name || "call"}${args ? ` ${args}` : ""}`
  return { type: "text", text: line.length > max ? `${line.slice(0, Math.max(1, max - 1))}…` : line }
}

function compact(message, cfg) {
  const role = message?.role
  if (role === "tool" || role === "tool-result") return []
  if (role !== "assistant") {
    if (role === "user" && !cfg.media) {
      const content = contentOf(message).filter((p) => p.type !== "media")
      if (content.length > 0) return [{ ...message, content }]
    }
    return [message]
  }
  const content = contentOf(message).flatMap((part) => {
    if (DROP.has(part.type)) return part.type === "tool-call" && cfg.toolLine > 0 ? [stub(part, cfg.toolLine)] : []
    if (part.type === "text") return cfg.text ? [part] : []
    if (part.type === "media") return cfg.media ? [part] : []
    return [part]
  })
  if (content.length === 0) return []
  const copy = { ...message, content }
  delete copy.native
  delete copy.providerMetadata
  return [copy]
}

export function trimMessages(messages, cfg) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const users = []
  for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "user") users.push(i)
  if (users.length === 0) return messages
  const cut = users[Math.max(0, users.length - 1 - cfg.keep)]
  const head = messages.slice(0, cut).flatMap((m) => compact(m, cfg))
  return head.concat(messages.slice(cut))
}

export default {
  id: "simple-trim",
  async setup(ctx) {
    const base = opts(ctx)
    trace(`loaded v=${VERSION} keep=${base.keep} toolLine=${base.toolLine} text=${base.text} media=${base.media}`)

    const registerCommands = async () => {
      if (typeof ctx?.command?.transform !== "function") return
      await ctx.command.transform((editor) => {
      editor.add({
        name: "trim",
        description: "压缩上下文（不调用模型），可选参数：0 / 1 / 2 / stub / off",
        execute: async ({ sessionID, prompt }) => {
          try {
            const raw = String(prompt?.text ?? "").trim()
            const parsed = parseTrimArg(raw)
            const level = parsed === undefined ? { enabled: true, keep: 0, toolLine: 0, text: true, media: false } : parsed
            const data = { ...readArmed() }
            if (level === null) delete data[sessionID]
            else data[sessionID] = { ...level, at: Date.now() }
            saveArmed(data)
            trace(
              `command trim session=${sessionID} arg=${JSON.stringify(prompt?.text ?? "")} ` +
                (level === null ? "off" : `keep=${level.keep} toolLine=${level.toolLine}`),
            )
            let message
            if (level === null) message = "已关闭：恢复完整历史，下一次请求生效"
            else if (level.toolLine > 0) message = `已开启：历史工具调用保留一行 stub（toolLine=${level.toolLine}），下一次请求生效`
            else if (level.keep > 0) message = `已开启：保留最近 ${level.keep} 轮完整历史（keep=${level.keep}），下一次请求生效`
            else message = "已开启：历史只保留用户与助手正文（keep=0），下一次请求生效"
            if (parsed === undefined) message = `未知参数 "${raw}"，已按 keep=0 处理。${message}`
            await notify(ctx, sessionID, message)
          } catch (error) {
            trace(`command trim error session=${sessionID} ${error?.stack || error}`)
          }
        },
      })
      editor.add({
        name: "untrim",
        description: "恢复完整历史（不调用模型）",
        execute: async ({ sessionID }) => {
          try {
            const data = { ...readArmed() }
            delete data[sessionID]
            saveArmed(data)
            trace(`command untrim session=${sessionID}`)
            await notify(ctx, sessionID, "已关闭：恢复完整历史，下一次请求生效")
          } catch (error) {
            trace(`command untrim error session=${sessionID} ${error?.stack || error}`)
          }
        },
      })
      })
    }
    try {
      await registerCommands()
    } catch (error) {
      trace(`command register error ${error?.stack || error}`)
    }

    const seen = new Set()

    await ctx.session.hook("context", (event) => {
      try {
        const sid = event?.sessionID || "?"
        const armed = sessionState(readArmed(), event?.sessionID)
        if (!armed) {
          // 每个会话只记一次，用来区分「hook 没跑」和「hook 跑了但这个会话没 /trim」
          if (!seen.has(sid)) {
            seen.add(sid)
            trace(`idle session=${sid} (not armed)`)
          }
          return
        }
        if (!Array.isArray(event.messages)) return

        const cfg = {
          keep: Math.max(0, Number(armed.keep ?? base.keep)) || 0,
          toolLine: Number(armed.toolLine ?? base.toolLine) || 0,
          text: armed.text ?? base.text,
          media: armed.media ?? base.media,
        }
        const before = event.messages.length
        const charsBefore = chars(event.messages)
        const next = trimMessages(event.messages, cfg)
        event.messages.splice(0, event.messages.length, ...next)
        trace(
          `trim session=${sid} keep=${cfg.keep} toolLine=${cfg.toolLine} ` +
            `messages ${before}->${event.messages.length} chars ${charsBefore}->${chars(event.messages)}`,
        )
        if (process.env.SIMPLE_TRIM_LOG === "1") {
          console.error(`[simple-trim] ${sid} ${before} -> ${event.messages.length} messages (keep=${cfg.keep})`)
        }
      } catch (error) {
        // 绝不把异常抛回 opencode：否则整轮会话会 "Failed to drain Session"
        trace(`error session=${event?.sessionID || "?"} ${error?.stack || error}`)
      }
    })
  },
}
