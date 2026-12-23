// 纯逻辑自检：不需要 opencode、不需要 provider。
//   node test.mjs
import assert from "node:assert/strict"
import { trimMessages } from "./server.js"

const text = (t) => ({ type: "text", text: t })
const call = (name, input) => ({ type: "tool-call", name, input, toolCallId: `c-${name}` })
const result = (name, out) => ({ type: "tool-result", name, output: out, toolCallId: `c-${name}` })

const history = [
  { role: "user", content: [text("q1")] },
  {
    role: "assistant",
    native: { sig: "x" },
    providerMetadata: { p: 1 },
    content: [{ type: "reasoning", text: "think" }, text("a1"), call("read", { filePath: "a.ts" })],
  },
  { role: "tool", content: [result("read", { big: "output" })] },
  { role: "user", content: [text("q2")] },
  {
    role: "assistant",
    content: [call("edit", { filePath: "b.ts" }), text("a2")],
  },
  { role: "tool", content: [result("edit", "ok")] },
  { role: "user", content: [text("q3")] },
  { role: "assistant", content: [call("grep", { pattern: "x" })] },
]

const cfg = { keep: 0, toolLine: 0, text: true, media: false }

// 1) keep=0：历史（q3 之前）只剩 user 文本和助手正文；当前轮（q3 之后）原样
{
  const out = trimMessages(history, cfg)
  const before = out.slice(0, out.findIndex((m) => m.role === "user" && m.content[0].text === "q3"))
  assert.deepEqual(
    before.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
    "历史里工具消息与 tool-call/reasoning 应被删除",
  )
  assert.equal(before[1].content.length, 1)
  assert.equal(before[1].content[0].text, "a1")
  // 重写过的消息要摘掉 provider 原生内容
  assert.equal(before[1].native, undefined)
  assert.equal(before[1].providerMetadata, undefined)
  // 当前轮（含未完成的工具调用）必须原样
  assert.deepEqual(out.slice(out.length - 2), history.slice(history.length - 2))
  // tool-call 与 tool 结果成对消失，不留孤儿（本轮还没产生 tool 结果，所以最终不应有任何 tool 消息）
  assert.equal(out.filter((m) => m.role === "tool").length, 0)
  // 当前轮的 tool-call 必须还在（否则模型不知道自己要做什么）
  assert.equal(out[out.length - 1].content[0].type, "tool-call")
}

// 2) keep=1：最近完成的轮次（q2 及其工具往返）完整保留，更早的 q1 轮被压
{
  const out = trimMessages(history, { ...cfg, keep: 1 })
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "user", "assistant", "tool", "user", "assistant"])
  assert.deepEqual(out.slice(2, 5), history.slice(3, 6), "keep=1 应原样保留最近一轮的 call/result")
  assert.equal(out[1].content.length, 1, "更早的轮次仍然被压缩")
}

// 3) toolLine：tool-call 变成一行 stub，长度受限
{
  const out = trimMessages(history, { ...cfg, toolLine: 40 })
  const stub = out[1].content.find((p) => p.type === "text" && p.text.startsWith("[tool]"))
  assert.ok(stub, "应生成 stub 文本")
  assert.ok(stub.text.length <= 40, `stub 应被截断，实际 ${stub.text.length}`)
}

// 4) text=false：历史里只剩 user（当前轮照常保留）
{
  const out = trimMessages(history, { ...cfg, text: false })
  assert.deepEqual(out.map((m) => m.role), ["user", "user", "user", "assistant"])
  assert.equal(out[out.length - 1].content[0].type, "tool-call")
}

// 5) 没有 user 消息：不动
assert.deepEqual(trimMessages([{ role: "assistant", content: [text("x")] }], cfg), [{ role: "assistant", content: [text("x")] }])

// 6) 空输入 / 非数组：不动
assert.deepEqual(trimMessages([], cfg), [])
assert.equal(trimMessages(undefined, cfg), undefined)

// 7) 幂等：裁两次结果一致
{
  const once = trimMessages(history, cfg)
  const twice = trimMessages(once, cfg)
  assert.deepEqual(twice, once)
}

// 8) 只有工具调用、裁完为空的 assistant 必须整条删（否则空 content 会报错）
{
  const solo = [
    { role: "user", content: [text("q1")] },
    { role: "assistant", content: [call("read", { filePath: "a.ts" })] },
    { role: "tool", content: [result("read", "x")] },
    { role: "user", content: [text("q2")] },
  ]
  const out = trimMessages(solo, cfg)
  assert.deepEqual(out.map((m) => m.content[0]?.text ?? m.role), ["q1", "q2"])
}

console.log("ok  trimMessages: keep/stub/text/幂等/空消息/边界")
console.log("all tests passed")
