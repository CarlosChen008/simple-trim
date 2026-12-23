// 端到端自检（不需要 provider）：加载真实 server.js，模拟 opencode 调用 hook。
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from "node:fs"
import plugin from "./server.js"
import { STATE_DIR, STATE_FILE, TRACE_FILE } from "./shared.js"

const hooks = {}
const commands = {}
const notices = []
await plugin.setup({
  options: {},
  session: {
    hook: async (name, fn) => { hooks[name] = fn },
    synthetic: async (input) => { notices.push(input) },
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

const mk = () => [
  { role: "user", content: [{ type: "text", text: "q1" }] },
  { role: "assistant", content: [{ type: "reasoning", text: "r" }, { type: "text", text: "a1" }, { type: "tool-call", name: "read", input: { filePath: "a.ts" }, toolCallId: "c1" }] },
  { role: "tool", content: [{ type: "tool-result", name: "read", output: "BIG", toolCallId: "c1" }] },
  { role: "user", content: [{ type: "text", text: "q2" }] },
  { role: "assistant", content: [{ type: "tool-call", name: "bash", input: { cmd: "ls" }, toolCallId: "c2" }] },
]

mkdirSync(STATE_DIR, { recursive: true })
let originalState = null
try { originalState = readFileSync(STATE_FILE, "utf8") } catch {}
writeFileSync(STATE_FILE, JSON.stringify({
  ses_armed0: { enabled: true, keep: 0, toolLine: 0, at: 1 },
  ses_armed1: { enabled: true, keep: 1, toolLine: 0, at: 1 },
  ses_stub: { enabled: true, keep: 0, toolLine: 30, at: 1 },
  ses_off: { enabled: false, keep: 0, toolLine: 0, at: 1 },
}))

let failed = 0
const check = (label, condition, detail = "") => {
  console.log(`${condition ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`)
  if (!condition) failed++
}

// 1) 没 /trim 过的会话：原样
{
  const m = mk()
  await hooks.context({ sessionID: "ses_plain", messages: m })
  check("未 armed 原样", JSON.stringify(m) === JSON.stringify(mk()))
}

// 2) armed keep0：历史压成 user+正文，当前轮原样（4 条）
{
  const m = mk()
  await hooks.context({ sessionID: "ses_armed0", messages: m })
  check("armed keep0 条数 5->4", m.length === 4, `实际 ${m.length}`)
  check("压掉 reasoning/tool-call/tool 结果", m[1].content.length === 1 && m[1].content[0].text === "a1")
  check("当前轮 tool-call 保留", m[3].content[0].type === "tool-call" && m[3].content[0].name === "bash")
}

// 3) armed keep1：最近一轮完整保留
{
  const m = mk()
  await hooks.context({ sessionID: "ses_armed1", messages: m })
  check("armed keep1 原样 5", m.length === 5 && m[2].role === "tool")
}

// 4) stub
{
  const m = mk()
  await hooks.context({ sessionID: "ses_stub", messages: m })
  const line = m[1].content.find((p) => p.text && p.text.startsWith("[tool]"))
  check("toolLine 生成 stub", Boolean(line) && line.text.length <= 30, line && line.text)
}

// 5) enabled:false 等同未 armed
{
  const m = mk()
  await hooks.context({ sessionID: "ses_off", messages: m })
  check("enabled:false 不裁", m.length === 5)
}

// 6) hook 内部异常必须 fail-open（不能抛，不能让整轮会话挂掉）
{
  const m = mk()
  Object.defineProperty(m[1], "content", { get() { throw new Error("boom") }, configurable: true })
  let threw = false
  try {
    await hooks.context({ sessionID: "ses_armed0", messages: m })
  } catch {
    threw = true
  }
  check("异常不抛出（fail-open）", !threw)
}

// 7) server 侧命令：Web 也能用 /trim、/untrim，只写状态文件不发模型请求
{
  check("注册 trim/untrim 命令", Boolean(commands.trim && commands.untrim))
  await commands.trim.execute({ sessionID: "ses_cmd", prompt: { text: "1" } })
  check("/trim 1 写 armed", JSON.parse(readFileSync(STATE_FILE, "utf8")).ses_cmd?.keep === 1)
  check("/trim 1 有提示且不发模型请求", notices.length === 1 && notices[0].resume === false && /keep=1/.test(notices[0].text), notices[0]?.text)
  await commands.trim.execute({ sessionID: "ses_cmd", prompt: { text: "stub" } })
  check("/trim stub 写 toolLine", JSON.parse(readFileSync(STATE_FILE, "utf8")).ses_cmd?.toolLine === 80)
  check("/trim stub 有提示", notices.length === 2 && /stub/.test(notices[1].text), notices[1]?.text)
  await commands.untrim.execute({ sessionID: "ses_cmd" })
  check("/untrim 删除 armed", !("ses_cmd" in JSON.parse(readFileSync(STATE_FILE, "utf8"))))
  check("/untrim 有提示", notices.length === 3 && /恢复完整历史/.test(notices[2].text), notices[2]?.text)
}

// 8) TUI 侧：收到 simple-trim 系统提示时弹 toast
{
  const { default: tui } = await import("./tui.js")
  const toasts = []
  const handlers = {}
  await tui.setup({
    event: { on: (name, fn) => { handlers[name] = fn; return () => {} } },
    ui: { toast: { show: (t) => toasts.push(t) } },
  })
  handlers["session.inbox.enqueued"]?.({ data: { item: { type: "synthetic", payload: { description: "已开启", metadata: { source: "simple-trim" } } } } })
  check("TUI toast 反馈", toasts.length === 1 && toasts[0].message === "已开启", toasts[0]?.message)
  handlers["session.inbox.enqueued"]?.({ data: { item: { type: "user", payload: { text: "hi" } } } })
  check("TUI 不响应普通消息", toasts.length === 1)
}

// 恢复 e2e 之前的真实状态，别把用户 /trim 过的会话清掉
if (originalState === null) {
  try { unlinkSync(STATE_FILE) } catch {}
} else {
  writeFileSync(STATE_FILE, originalState)
}

console.log(failed === 0 ? "\nall e2e checks passed" : `\n${failed} failed`)

console.log("\n--- trace (last 6) ---")
console.log(readFileSync(TRACE_FILE, "utf8").trim().split("\n").slice(-6).join("\n"))
process.exit(failed === 0 ? 0 : 1)
