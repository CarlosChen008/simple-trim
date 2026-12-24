# simple-trim

OpenCode v2 插件：**手动、一次性**压缩已有上下文，全程不调用模型。`/compact` 的零 LLM 便宜替代品。

- `/trim [0|1|2|stub]` → 记下「此刻已有历史的 cutoff 下标」，下一次请求把 cutoff **之前**的工具调用、工具结果、思考去掉；完整原文备份到文件
- cutoff **之后**新增的一切（思考、工具调用、工具输出、新消息）永不被裁剪，无需再次 `/trim`
- 只有你在想再压一次新积累的历史时才再次执行 `/trim`（会推进 cutoff 并生成新备份）
- 没有 `/untrim` 命令：磁盘历史从不改写，删除 `armed.json` 里该会话条目即可恢复完整请求

效果：执行一次后，TUI/Web 的上下文占用会下降（因为出站请求真的变短）；未来对话质量不受影响。

## 安装

要求 OpenCode **v2**（实测 2.6.6），以及本机有 `git`。

```bash
opencode plugin add git+https://github.com/CarlosChen008/simple-trim.git#v2.0.0
```

固定到某个版本（推荐，避免上游改动影响）；去掉 `#v2.0.0` 则跟随 `main`。`github:CarlosChen008/simple-trim` 也能用，但 npm 对 `github:` 短写默认走 SSH；没配 GitHub SSH key 时请用上面的 `git+https://`。

装完/改完必须让服务端重新加载插件，否则会出现“命令有、写盘有，但请求没被裁”：

```bash
opencode reload            # 通常够
opencode service restart   # 保险
```

并重开当前 TUI 进程（旧进程内存里可能还留着旧命令）。

也可以从源码手动安装：把本目录放到 `~/.config/opencode/plugins/simple-trim/`，无需 `npm install`、无需构建。包只暴露 `./server` 一个入口；TUI 和 Web 共用 `/trim` 命令（由 server 侧 `ctx.command.transform` 注册）。

## 用法

| 命令 | 效果 |
|---|---|
| `/trim` | 等同 `/trim 0` |
| `/trim 0` | 已有历史只留 user 文本 + 助手正文（最省，默认） |
| `/trim 1` | 已有历史保留最近一轮完整（含工具调用/结果） |
| `/trim 2` | 已有历史保留最近两轮完整 |
| `/trim stub` | `keep 0`，但历史工具调用换成一行 `[tool] read {...}` |
| `/trim status` | 回报当前状态（off / pending / cutoff=N） |

命令反馈通过 `ctx.session.synthetic({ resume: false })` 写进会话（只进 inbox、不启动 agent，零 LLM 调用），TUI 与 Web 都能看到。

## 状态机

1. 执行 `/trim` → 只写 `armed.json`: `{ pending: true, keep, ... }`，并往会话里留一条 synthetic 反馈（`resume:false`，零 LLM 调用）
2. **下一次请求**进入 `context` hook：
   - 记录 `cutoff = event.messages.length`（此刻已有历史条数）
   - 把完整原始 messages 备份到 `~/.local/share/opencode/simple-trim/backups/<sessionID>-<时间戳>.json`
   - 状态更新为 `{ pending: false, cutoff, anchor, backup, ... }`
   - 对 `messages.slice(0, cutoff)` 执行 `trimMessages`，`slice(cutoff)` 原样接回
3. 之后每次请求：只裁 `messages[0..cutoff)`，cutoff 之后原样放行
4. 再次 `/trim`：重新 pending，下次请求把 cutoff 推进到最新并重新备份

安全阀：`anchor` 是 `messages[cutoff-1]` 的指纹。若历史被 revert/compact 改写（长度变短或锚点不一致），hook **跳过裁剪**并写 trace，绝不按错位下标乱删。

## 状态 / 备份 / trace

- 状态：`~/.local/share/opencode/simple-trim/armed.json`
- 备份：`~/.local/share/opencode/simple-trim/backups/*.json`（完整原始 messages，含工具输出和思考）
- trace：`~/.local/share/opencode/simple-trim/trace.log`（无条件写，`SIMPLE_TRIM_TRACE=0` 关，>256KB 自动清空）

```bash
tail -f ~/.local/share/opencode/simple-trim/trace.log
```

典型 trace：

```
loaded v=2.0.0 ...
command trim session=ses_xxx arg="" pending keep=0
cutoff session=ses_xxx cutoff=798 backup=/.../ses_xxx-2026-....json   # 首次请求：备份 + 记 cutoff
trim session=ses_xxx keep=0 toolLine=0 cutoff=798 messages 798->61 chars 1663402->34857
stale-cutoff session=ses_xxx cutoff=798 ... (skip)                     # 历史被改动，跳过
error session=ses_xxx ...                                              # 内部错误，已 fail-open
```

## 恢复完整请求

插件不改磁盘历史，所以删除 `armed.json` 里该会话的条目即可立刻恢复（或把整文件重置为 `{}`）。备份文件保留供查阅。

## 裁剪规则

对 `messages[0..cutoff)`，以其中最后一条 user 消息为界：

- cutoff 定在请求开始时，prefix 内部保留最后一条 user
- `tool` 结果整条删；`tool-call` / `reasoning` 删（或 `stub` 档换成一行）；只剩工具/思考的 assistant 消息整条删
- 重写过的 assistant 消息摘掉 `native` / `providerMetadata`
- cutoff 之后的消息完全不经过裁剪函数

协议约束：tool-call 与 tool-result 成对删；不产生空 content；历史错位时跳过（fail-open）。

## 旋钮

| 键 | 环境变量 | 默认 | 含义 |
|---|---|---|---|
| `keep` | `SIMPLE_TRIM_KEEP` | `0` | 命令参数会写入状态，覆盖此默认 |
| `toolLine` | `SIMPLE_TRIM_TOOL_LINE` | `0` | 0 = 工具调用整条丢；>0 = 一行 stub |
| `text` | `SIMPLE_TRIM_TEXT` | `1` | 历史里是否保留助手正文 |
| `media` | `SIMPLE_TRIM_MEDIA` | `0` | 历史里的图片/附件是否保留 |
| `note` | `SIMPLE_TRIM_NOTE` | `1` | 命令反馈；`SIMPLE_TRIM_NOTE=0` 静音 |

想固化配置也可以登记到 `opencode.json`：

```jsonc
{ "plugins": [ { "package": "git+https://github.com/CarlosChen008/simple-trim.git#v2.0.0", "options": { "keep": 1, "toolLine": 80 } } ] }
```

（用 `opencode plugin add` 安装时由它维护配置，别两处都写。）

## 开发

```bash
XDG_DATA_HOME=/tmp/simple-trim-test node test.mjs   # 纯裁剪逻辑
XDG_DATA_HOME=/tmp/simple-trim-test node e2e.mjs    # hook/命令/cutoff/备份/错位保护/fail-open
```

## 血泪教训

1. **hook 里抛异常 = 整轮会话失败**（v2 记成 `Failed to drain Session`）。hook 主体必须 `try/catch` + fail-open：出错只写 trace、原样放行。
2. **同一功能不要在两处注册**：TUI keymap 和 server command 各注册一个 `/trim` 会出现两条命令。只留 server 端 `ctx.command.transform`。
3. `/trim` 只写状态、不提交 prompt，所以零 LLM 调用；反馈走 `ctx.session.synthetic({ resume: false })`（只进 inbox，不启动 agent）。
4. 插件不能改磁盘历史（唯一请求钩子是出站 `context` hook），所以“恢复”是删状态，不是撤销改历史。
5. 装完必须 `opencode reload` 或 `service restart`；`opencode plugin list` 只反映配置解析，不代表运行实例已加载。
