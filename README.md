# simple-trim

OpenCode v2 插件：**手动**压缩上下文，全程不调用模型。
`/compact` 的零 LLM 便宜替代品 —— 相当于“把发给模型的历史剪短”，而不是“让模型写摘要”。

- `/trim`   → 设置压缩档位（写入状态文件，**不产生任何模型请求**）
- `/untrim` → 立即恢复完整历史

磁盘上的会话历史**永远不改**：裁剪只作用于下一次出站请求，所以随时可逆，比真 compact 更安全。
代价是“压缩”不体现在会话存储体积上，只体现在 prefill 长度上。

## 安装

要求 OpenCode **v2**（实测 2.6.6），以及本机有 `git`。

```bash
opencode plugin add git+https://github.com/CarlosChen008/simple-trim.git
```

固定到某个版本（推荐，避免上游改动影响）：

```bash
opencode plugin add git+https://github.com/CarlosChen008/simple-trim.git#v1.0.2
```

> `github:CarlosChen008/simple-trim` 也能用，但 npm 对 `github:` 短写默认走 SSH；没配 GitHub SSH key 时请用上面的 `git+https://`。

装完让服务端重新加载插件：

```bash
opencode reload            # 轻量：让配置/插件重载
opencode service restart   # 保险：重建服务实例（不影响会话数据）
```

也可以从源码手动安装：把本目录放到 `~/.config/opencode/plugins/simple-trim/`（或项目内的 `.opencode/plugins/simple-trim/`），无需 `npm install`、无需构建。`package.json` 的 `exports` 把同一个包拆成两个入口（`./server`、`./tui`），运行时分别加载。

`opencode plugin list` 只反映配置解析结果，不代表运行中的实例已经加载；改完代码/装完后务必 reload。

## 使用

TUI 与 Web 都用同一个 `/trim` 命令，用参数选档位（只写状态文件，不发模型请求）：

| 命令 | 效果 |
|---|---|
| `/trim` 或 `/trim 0` | keep 0：历史只留 user 和助手正文（默认） |
| `/trim 1` | 最近一轮完整保留 |
| `/trim 2` | 最近两轮完整保留 |
| `/trim stub` | keep 0，历史工具调用留一行 stub |
| `/trim off` 或 `/untrim` | 恢复完整历史 |

命令由 server 侧统一注册（`ctx.command.transform`），`tui.js` 不再重复注册 keymap 命令，所以 TUI 和 Web 的命令列表里都只有一个 `/trim`、`/untrim`。

执行后会往当前会话插入一条系统提示（`session.synthetic`，`resume:false` 不触发模型请求），例如 `已开启：历史只保留用户与助手正文（keep=0），下一次请求生效`，TUI 与 Web 都能看到。

## 旋钮

状态文件里的值优先；没写的项回落到插件 options / 环境变量 / 默认值。

| 键 | 环境变量 | 默认 | 含义 |
|---|---|---|---|
| `keep` | `SIMPLE_TRIM_KEEP` | `0` | 保留最近 N 个**已完成**轮次原样；0 = 历史零保真 |
| `toolLine` | `SIMPLE_TRIM_TOOL_LINE` | `0` | 0 = 工具调用整条丢；>0 = 换成一行 stub（值为最大字符数） |
| `text` | `SIMPLE_TRIM_TEXT` | `1` | 历史里是否保留助手正文 |
| `media` | `SIMPLE_TRIM_MEDIA` | `0` | 历史里的图片/附件是否保留（默认丢，很占 prefill） |

想固化配置也可以登记到 `opencode.json`：

```jsonc
{ "plugins": [ { "package": "git+https://github.com/CarlosChen008/simple-trim.git", "options": { "keep": 1, "toolLine": 80 } } ] }
```

（目录里的插件已自动加载，别两处都写；用 `opencode plugin add` 安装时由它维护配置。）

## 状态与 trace

- 状态（按 sessionID）：`~/.local/share/opencode/simple-trim/armed.json`
- trace（无条件写，`SIMPLE_TRIM_TRACE=0` 关闭，超过 256 KB 自动清空）：`~/.local/share/opencode/simple-trim/trace.log`

想看 hook 到底跑没跑：

```bash
tail -f ~/.local/share/opencode/simple-trim/trace.log
```

每行含义：

```
loaded v=1.0.0 keep=0 ...                       # server 半边加载成功
idle session=ses_xxx (not armed)                # hook 在跑，但这个会话没 /trim
trim session=ses_xxx keep=0 messages 12->4 chars 48211->3110   # 真的裁了
error session=ses_xxx ReferenceError: ...       # 出错了，但已 fail-open，会话不受影响
```

`opencode reload` 不会清空状态文件：重启后 `/trim` 过的会话仍然保持压缩。

## 行为

以“最后一条 user 消息”为当前轮边界：

- **当前轮原样保留**：本次工具调用的 call/result 不动，否则工具循环会断
- **历史**：`tool` 结果整条删；`tool-call` / `reasoning` 删（或粘成一行 stub）；只剩工具/思考的 assistant 消息整条删
- 重写过的 assistant 消息会摘掉 `native` / `providerMetadata`，避免残留已删条目的 provider 原生内容（reasoning 签名、原生 tool item）
- 没有 user 消息、或消息不是数组：不动

三条协议约束（改代码时别破）：tool-call 与 tool-result **成对删**；当前轮不裁；裁空的 assistant 消息要删掉。

## 已知取舍

- 模型看不到历史工具输出，会更容易重读文件/重跑命令；要连贯性就 `keep=1` 或 `toolLine>0`
- **prompt cache**：`keep=0` 时每次新 user 到来只重写上一轮尾部，到上一条 user 为止的前缀不变，前缀缓存仍可命中
- 状态文件用 mtime 缓存读取，TUI 与 server 必须同机同文件系统（本地 CLI 场景）；远程配对/desktop 不适用
- `opencode run` 不会走 `/trim`，需要时直接往 `armed.json` 写条目

## 开发

```bash
node test.mjs     # 纯逻辑自检，不需要 opencode / provider
node e2e.mjs      # 端到端自检：模拟 opencode 调用 hook，并验证 /trim /untrim
```

## 血泪教训

1. **hook 里抛异常 = 整轮会话失败。** v2 会把它记成 `Failed to drain Session` 并中断当前回合，用户看到的就是“AI 不回话了”。所以 `server.js` 的 hook 主体包了 `try/catch`，出错只写 trace、原样放行（fail-open）。改任何 hook 代码都要保留这层。
2. `options` 回调必须挂在**每个 option 上**，顶层的 `onSelect` 在 2.4.6 不触发。
3. 发行包里的 `tui.d.ts` 写的是 `keymap.registerLayer`，运行时实际是 `keymap.layer`。
