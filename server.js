// simple-trim — server 侧：/trim 只压缩「执行命令那一刻已有的历史」（一次性 cutoff），
// 之后新增的思考/工具输出永远原样放行。不调用模型。
// 原则：这个 hook 永远不能抛异常。任何内部错误都 fail-open（保持原样）并写 trace。
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BACKUP_DIR, invalidateArmed, readArmed, sessionState, STATE_DIR, STATE_FILE, trace, VERSION } from "./shared.js"

const DROP = new Set(["tool-call", "reasoning"])

const LEVELS = {
  "": { keep: 0, toolLine: 0, text: true, media: false },
  0: { keep: 0, toolLine: 0, text: true, media: false },
  keep0: { keep: 0, toolLine: 0, text: true, media: false },
  1: { keep: 1, toolLine: 0, text: true, media: false },
  keep1: { keep: 1, toolLine: 0, text: true, media: false },
  2: { keep: 2, toolLine: 0, text: true, media: false },
  keep2: { keep: 2, toolLine: 0, text: true, media: false },
  stub: { keep: 0, toolLine: 80, text: true, media: false },
}

// 返回值：undefined = 不认识该参数；对象 = 开启该档位
function parseTrimArg(text) {
  const arg = String(text ?? "").trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(LEVELS, arg) ? LEVELS[arg] : undefined
}

function saveArmed(data) {
  mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, STATE_FILE)
  invalidateArmed()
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
    note: bool(o.note ?? env("SIMPLE_TRIM_NOTE", undefined), true),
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

/** 轻量指纹：用于确认 cutoff 位置在会话历史里还没错位（revert/compact 之后可能变） */
function fingerprint(message) {
  try {
    const s = JSON.stringify(message ?? null)
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16)
  } catch {
    return null
  }
}

function backup(sessionID, messages, cfg) {
  mkdirSync(BACKUP_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const safe = String(sessionID || "session").replace(/[^\w.-]/g, "_")
  let file = join(BACKUP_DIR, `${safe}-${stamp}.json`)
  for (let i = 1; existsSync(file); i++) file = join(BACKUP_DIR, `${safe}-${stamp}-${i}.json`)
  const payload = { sessionID, at: Date.now(), cutoff: messages.length, cfg, messages }
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(payload))
  renameSync(tmp, file)
  return file
}

function summaryNote(level) {
  const bits = [`keep=${level.keep}`]
  if (level.toolLine > 0) bits.push(`toolLine=${level.toolLine}`)
  if (!level.text) bits.push("text=off")
  return bits.join(" ")
}

export default {
  id: "simple-trim",
  async setup(ctx) {
    const base = opts(ctx)
    trace(`loaded v=${VERSION} keep=${base.keep} toolLine=${base.toolLine} text=${base.text} media=${base.media} note=${base.note}`)

    // 不走模型、但能在会话里看到一行反馈的通道：synthetic(resume:false)
    // resume:false = 只进 inbox，不启动 agent，因此不会产生任何 LLM 调用。
    const note = async (sessionID, text, description) => {
      if (!base.note) return
      try {
        if (typeof ctx?.session?.synthetic !== "function") return
        await ctx.session.synthetic({ sessionID, text, description, resume: false })
      } catch (error) {
        trace(`note failed session=${sessionID} ${error?.stack || error}`)
      }
    }

    const registerCommands = async () => {
      if (typeof ctx?.command?.transform !== "function") return
      await ctx.command.transform((editor) => {
        editor.add({
          name: "trim",
          description: "一次性压缩已有上下文（不调用模型）。参数：0 / 1 / 2 / stub / status",
          execute: async ({ sessionID, prompt }) => {
            try {
              const raw = String(prompt?.text ?? "").trim().toLowerCase()
              if (raw === "status") {
                const cur = sessionState(readArmed(), sessionID)
                const desc = !cur
                  ? "off"
                  : cur.cutoff === undefined
                    ? `pending (${summaryNote(cur)})`
                    : `cutoff=${cur.cutoff} ${summaryNote(cur)}`
                await note(sessionID, `[simple-trim] status: ${desc}`, `simple-trim: ${desc}`)
                trace(`command trim status session=${sessionID} ${desc}`)
                return
              }
              const level = parseTrimArg(raw)
              if (level === undefined) {
                await note(sessionID, "[simple-trim] 未知参数。用 /trim 0|1|2|stub|status", "simple-trim: 未知参数（用 0/1/2/stub/status）")
                trace(`command trim bad-arg session=${sessionID} arg=${JSON.stringify(prompt?.text ?? "")}`)
                return
              }
              const data = { ...readArmed() }
              data[sessionID] = { pending: true, ...level, at: Date.now() }
              saveArmed(data)
              trace(`command trim session=${sessionID} arg=${JSON.stringify(prompt?.text ?? "")} pending ${summaryNote(level)}`)
              await note(
                sessionID,
                `[simple-trim] 已记录（${summaryNote(level)}）。下一次请求会把此刻已有的历史压缩并完整备份到 ${BACKUP_DIR}/；` +
                  `之后新增的思考、工具调用和工具输出不再裁剪，无需再次执行。恢复原历史只需删除 armed.json 里该会话的条目。`,
                `simple-trim: ${summaryNote(level)}（下次请求生效，不调用模型）`,
              )
            } catch (error) {
              trace(`command trim error session=${sessionID} ${error?.stack || error}`)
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
        const mapping = readArmed()
        const armed = sessionState(mapping, event?.sessionID)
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

        // 首次应用（pending）：把此刻的完整历史备份，并记下 cutoff 下标；
        // 之后所有请求只裁 messages[0..cutoff)，cutoff 之后的新内容原样放行。
        let entry = armed
        if (entry.pending || entry.cutoff === undefined) {
          const original = event.messages.slice()
          const file = backup(sid, original, cfg)
          const cutoff = original.length
          entry = {
            ...entry,
            pending: false,
            cutoff,
            anchor: cutoff > 0 ? fingerprint(original[cutoff - 1]) : null,
            backup: file,
            appliedAt: Date.now(),
          }
          mapping[sid] = entry
          saveArmed(mapping)
          trace(`cutoff session=${sid} cutoff=${cutoff} backup=${file}`)
        }

        const cutoff = Number(entry.cutoff)
        if (!Number.isInteger(cutoff) || cutoff <= 0) return
        if (event.messages.length < cutoff) {
          trace(`stale-cutoff session=${sid} cutoff=${cutoff} have=${event.messages.length} (skip)`)
          return
        }
        if (entry.anchor && fingerprint(event.messages[cutoff - 1]) !== entry.anchor) {
          trace(`stale-cutoff session=${sid} cutoff=${cutoff} anchor mismatch (skip)`)
          return
        }

        const before = event.messages.length
        const charsBefore = chars(event.messages)
        const prefix = event.messages.slice(0, cutoff)
        const tail = event.messages.slice(cutoff)
        const next = trimMessages(prefix, cfg).concat(tail)
        // 原地替换，避免实现方持有原数组引用
        event.messages.splice(0, event.messages.length, ...next)
        trace(
          `trim session=${sid} keep=${cfg.keep} toolLine=${cfg.toolLine} cutoff=${cutoff} ` +
            `messages ${before}->${event.messages.length} chars ${charsBefore}->${chars(event.messages)}`,
        )
        if (process.env.SIMPLE_TRIM_LOG === "1") {
          console.error(`[simple-trim] ${sid} ${before} -> ${event.messages.length} messages (keep=${cfg.keep}, cutoff=${cutoff})`)
        }
      } catch (error) {
        // 绝不把异常抛回 opencode：否则整轮会话会 "Failed to drain Session"
        trace(`error session=${event?.sessionID || "?"} ${error?.stack || error}`)
      }
    })
  },
}
