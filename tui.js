// simple-trim — TUI 侧入口。
// /trim 与 /untrim 统一由 server 侧注册（ctx.command.transform），TUI 与 Web 共用同一份命令。
// 这里不再注册 keymap 命令，否则 TUI 里会出现两个同名 /trim。
export default {
  id: "simple-trim",
  async setup() {},
}
