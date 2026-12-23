// simple-trim — TUI 侧入口。
// /trim 与 /untrim 统一由 server 侧注册（ctx.command.transform），TUI 与 Web 共用同一份命令。
// 这里不再注册 keymap 命令，否则 TUI 里会出现两个同名 /trim。
// 只监听 server 发出的 simple-trim 系统提示，弹一个 toast 作为即时反馈。
export default {
  id: "simple-trim",
  async setup(api) {
    try {
      if (typeof api?.event?.on !== "function" || typeof api?.ui?.toast?.show !== "function") return
      const off = api.event.on("session.inbox.enqueued", (event) => {
        const item = event?.data?.item
        if (!item || item.type !== "synthetic") return
        if (item.payload?.metadata?.source !== "simple-trim") return
        const message = item.payload?.description || item.payload?.text || ""
        if (!message) return
        api.ui.toast.show({ title: "simple-trim", message, variant: "success" })
      })
      if (typeof api.lifecycle?.onDispose === "function" && typeof off === "function") {
        api.lifecycle.onDispose(off)
      }
    } catch {
      // TUI 提示失败不影响 server 侧裁剪
    }
  },
}
