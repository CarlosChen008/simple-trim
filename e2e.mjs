// 端到端自检（不需要 provider）：加载真实 server.js，模拟 opencode 调用 hook。
// 建议隔离状态目录：XDG_DATA_HOME=/tmp/simple-trim-test node e2e.mjs
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import plugin from "./server.js"
import { STATE_DIR, STATE_FILE, TRACE_FILE } from "./shared.js"

const hooks = {}
const commands = {}
const notes = []
await plugin.setup({
  options: {},
  session: {
    hook: async (name, fn) => { hooks[name] = fn },
    synthetic: async (input) => { notes.push(input); return { data: input } },
  },
  command: {
    transform: async (fn) => {
      fn({ add: (cmd) => { commands[cmd.name] = cmd } })
    },
  },
})

if (typeof hooks.context !== "function") {
  console.log("FAIL context hook 没有注册")
  process.exit(1)
}

const text = (t) => ({ type: "text", text: t })
const call = (name, id) => ({ type: "tool-call", name, input: { filePath: `${name}.ts` }, toolCallId: id })
const result = (id, out) => ({ type: "tool-result", name: "read", output: out, toolCallId: id })

// 已有历史：q1 / 思考+正文+工具调用 / 工具结果 / q2（执行 /trim 时一般停在这里）
const mk = () => [
  { role: "user", content: [text("q1")] },
  { role: "assistant", content: [{ type: "reasoning", text: "old think" }, text("a1"), call("read", "c1")] },
  { role: "tool", content: [result("c1", "BIG")] },
  { role: "user", content: [text("q2")] },
]
// cutoff 之后新增的未来内容（思考、工具调用、工具结果、新用户）
const future = () => [
  { role: "assistant", content: [{ type: "reasoning", text: "future think" }, text("future ans"), call("bash", "c3")] },
  { role: "tool", content: [result("c3", "FUTURE")] },
  { role: "user", content: [text("q3")] },
  { role: "assistant", content: [{ type: "reasoning", text: "q3 think" }, text("a3")] },
]

mkdirSync(STATE_DIR, { recursive: true })
let originalState = null
try { originalState = readFileSync(STATE_FILE, "utf8") } catch {}
writeFileSync(STATE_FILE, JSON.stringify({
  // 新版 pending 状态（/trim 写下的样子）
  ses_pending: { pending: true, keep: 0, toolLine: 0, text: true, media: false, at: 1 },
  ses_keep1: { pending: true, keep: 1, toolLine: 0, text: true, media: false, at: 1 },
  ses_stub: { pending: true, keep: 0, toolLine: 30, text: true, media: false, at: 1 },
}))

let failed = 0
const check = (label, condition, detail = "") => {
  console.log(`${condition ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
  if (!condition) failed++
}
const state = () => JSON.parse(readFileSync(STATE_FILE, "utf8"))
const cleanup = new Set()

// 1) 没 /trim 过的会话：原样
{
  const m = mk()
  await hooks.context({ sessionID: "ses_plain", messages: m })
  check("未 armed 原样", JSON.stringify(m) === JSON.stringify(mk()))
}

// 2) pending keep0：首次请求记录 cutoff、备份、只裁 cutoff 之前的已有历史
let cutoff0 = 0
let backup0 = null
{
  const original = mk()
  const m = original.slice()
  await hooks.context({ sessionID: "ses_pending", messages: m })
  const e = state().ses_pending
  cutoff0 = e.cutoff
  backup0 = e.backup
  if (backup0) cleanup.add(backup0)
  check("首次请求记录 cutoff=4 且 pending 清除", e.pending === false && e.cutoff === 4, JSON.stringify(e).slice(0, 120))
  check("已有历史被压成 3 条（剩 user + 正文）", m.length === 3 && m[1].content[0].text === "a1", `len=${m.length}`)
  check("旧 reasoning/tool-call/tool 结果消失", !JSON.stringify(m).includes("old think") && !JSON.stringify(m).includes("BIG"))
  check("备份文件存在且是完整原始历史", backup0 && existsSync(backup0) && JSON.stringify(JSON.parse(readFileSync(backup0, "utf8")).messages) === JSON.stringify(original))
}

// 3) 后续请求：cutoff 之后新增的思考/工具/用户/助手全部原样保留
{
  const m = mk().concat(future())
  await hooks.context({ sessionID: "ses_pending", messages: m })
  check("后续请求只裁前缀，未来内容原样", m.length === 3 + 4, `len=${m.length}`)
  check("未来 reasoning 保留", JSON.stringify(m).includes("future think") && JSON.stringify(m).includes("q3 think"))
  check("未来 tool-call / tool 结果保留", JSON.stringify(m).includes("FUTURE") && m.filter((x) => x.role === "tool").length === 1)
  check("cutoff 没被改动", state().ses_pending.cutoff === 4)
  const again = mk().concat(future())
  await hooks.context({ sessionID: "ses_pending", messages: again })
  check("多次请求结果一致（幂等）", JSON.stringify(again) === JSON.stringify(m))
}

// 4) 再次 /trim：更新 cutoff 到最新，把后来新增的内容也纳入压缩并重新备份
{
  await commands.trim.execute({ sessionID: "ses_pending", prompt: { text: "" } })
  check("/trim 再次执行 -> pending", state().ses_pending.pending === true)
  const full = mk().concat(future())
  const m = full.slice()
  await hooks.context({ sessionID: "ses_pending", messages: m })
  const e = state().ses_pending
  if (e.backup) cleanup.add(e.backup)
  check("再次 /trim 后 cutoff 推进到 8", e.cutoff === 8, `cutoff=${e.cutoff}`)
  check("新一轮备份包含 8 条完整历史", JSON.parse(readFileSync(e.backup, "utf8")).messages.length === 8)
  check("之前新增的 reasoning/工具也被压缩", !JSON.stringify(m).includes("future think") && !JSON.stringify(m).includes("FUTURE"))
  check("最后一条 user（q3）保留", m[m.length - 1].content?.[0]?.text === "q3" || JSON.stringify(m).includes("q3"))
}

// 5) keep=1 / stub 档位
{
  const m = mk()
  await hooks.context({ sessionID: "ses_keep1", messages: m })
  const e = state().ses_keep1
  if (e.backup) cleanup.add(e.backup)
  check("keep=1 保留最近一轮（q2 之前一轮不动）", m.length >= 3)
  const m2 = mk()
  await hooks.context({ sessionID: "ses_stub", messages: m2 })
  const e2 = state().ses_stub
  if (e2.backup) cleanup.add(e2.backup)
  const line = m2[1].content.find((p) => p.text && p.text.startsWith("[tool]"))
  check("stub 生成 tool 一行", Boolean(line) && line.text.length <= 30, line && line.text)
}

// 6) cutoff 错位（历史被 revert/compact 缩短或改写）：不裁、不抛
{
  await commands.trim.execute({ sessionID: "ses_rewrite", prompt: { text: "0" } })
  const m = mk()
  await hooks.context({ sessionID: "ses_rewrite", messages: m })
  const e = state().ses_rewrite
  if (e.backup) cleanup.add(e.backup)
  const short = mk().slice(0, 3)
  await hooks.context({ sessionID: "ses_rewrite", messages: short })
  check("消息变短（revert）时跳过", short.length === 3)
  const changed = mk().concat(future())
  changed[3] = { role: "user", content: [text("EDITED")] }
  const before = JSON.stringify(changed)
  await hooks.context({ sessionID: "ses_rewrite", messages: changed })
  check("锚点不一致时跳过（fail-open）", JSON.stringify(changed) === before)
}

// 7) hook 内部异常必须 fail-open（不能抛，不能让整轮会话挂掉）
{
  const m = mk()
  await commands.trim.execute({ sessionID: "ses_boom", prompt: { text: "0" } })
  Object.defineProperty(m[1], "content", { get() { throw new Error("boom") }, configurable: true })
  let threw = false
  try {
    await hooks.context({ sessionID: "ses_boom", messages: m })
  } catch {
    threw = true
  }
  const e = state().ses_boom
  if (e?.backup) cleanup.add(e.backup)
  check("异常不抛出（fail-open）", !threw)
}

// 8) 只有一个 /trim 命令，没有 /untrim；反馈只用 synthetic(resume:false)
{
  check("只注册 trim（无 untrim）", Boolean(commands.trim) && !commands.untrim)
  await commands.trim.execute({ sessionID: "ses_cmd", prompt: { text: "status" } })
  const last = notes[notes.length - 1]
  check("status 反馈", last.description.includes("off") || last.text.includes("off"), last?.description)
  await commands.trim.execute({ sessionID: "ses_cmd", prompt: { text: "1" } })
  check("/trim 1 写 pending keep1", state().ses_cmd?.pending === true && state().ses_cmd?.keep === 1)
  await commands.trim.execute({ sessionID: "ses_cmd", prompt: { text: "bogus" } })
  check("未知参数给提示", notes[notes.length - 1].description.includes("未知"))
  check("反馈全部 resume:false", notes.every((n) => n.resume === false))
  check("反馈带 description", notes.every((n) => typeof n.description === "string" && n.description.length > 0))
}

// 清理 e2e 痕迹，恢复真实状态
for (const f of cleanup) { try { unlinkSync(f) } catch {} }
if (originalState === null) {
  try { unlinkSync(STATE_FILE) } catch {}
} else {
  writeFileSync(STATE_FILE, originalState)
}

console.log(failed === 0 ? "\nall e2e checks passed" : `\n${failed} failed`)

if (existsSync(TRACE_FILE)) {
  console.log("\n--- trace (last 8) ---")
  console.log(readFileSync(TRACE_FILE, "utf8").trim().split("\n").slice(-8).join("\n"))
}
process.exit(failed === 0 ? 0 : 1)
