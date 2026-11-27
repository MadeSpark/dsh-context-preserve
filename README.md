# 上下文保全（dsh-context-preserve）

> 失败回合不再吞掉你刚发的指令。

## 它解决的是哪一类问题

你按下回车，界面把消息「排进队列」（`agent/inbox/spliced`），
但 Harness 并不是立刻把它写进会话历史——`user/message` 只在真正执行到那一步时才落盘：

```
preStep()  -> inbox.claim()                      写 splice（去掉 outcome 字段）
step()     -> prepareRequest()                   可能直接抛错（模型切换压缩失败 / 鉴权 / 路由 / 超时）
           -> system prompt 组装                  可能抛错
           -> session.append('user/message', …)  ← 只有走到这里，消息才算真的存在
finally    -> session.append('turn/end', …)      无论如何都会写
```

于是任何发生在 `prepareRequest()` 之前或之中的失败，都会让那条指令**只存在于 inbox 的一次 splice 里**：
不在模型历史里，也不在界面上下文中。你以为发出去了，实际上没了。

真实事故（本机 `session-54cd8d87-e134-4aee-998d-50cae2963c58`）：

| seq | 事件 | 关键内容 |
| --- | --- | --- |
| 1253 | `agent/inbox/spliced` | `next-turn` 插入「先做一个控制台，只能上传拓竹模型…」+ 1 张截图 |
| 1254 | `turn/start` | `{turn: 7}` |
| 1255 | `agent/inbox/spliced` | `{start: 0, removedCount: 1, inserted: []}` —— **没有 `outcome`**，这是被 step 取走 |
| 1264 | `turn/end` | `{turn: 7, reason: {kind: "error"}}`：切换模型时上下文压缩超时 |
| — | `user/message` | **从头到尾没有出现过** |

整个会话 1466 个事件里，只有这一条指令被吞掉；插件必须把它捞回来，而且不能多捞。

## 不变式

> 每一条被 `inbox.claim()` 取走的用户消息（splice **不带** `outcome`），
> 要么最终成为 `user/message` 表面事件，要么在回合结束时由本插件补写回去并立即持久化。

## 怎么做到的

1. `session/created`：把 `session.snapshotEvents()` 里的**全部历史**重放一遍
   （创建监听器是只读的，且能看到完整历史；进入已存在的会话不会再发 `session/event`，
   所以必须在这里补一次）。发现历史遗留的丢失指令就排队补写——这就是「冷启动抢救」。
2. `session/event`：实时折叠 `agent/inbox/spliced` / `user/message` / `turn/start` / `turn/end`。
   折叠规则逐条对齐 `@deepseek-ai/dsh-agent-loop` 的 `inboxProjectionDefinition`（含 clamp 行为）。
3. 在 `turn/end` 之后的下一个微任务里，把丢失的消息以**标准** `user/message` + `surfaceOp: "append"`
   写回会话，然后调用 `ctx.sessions.flush(session)` 落盘。
   微任务而不是同步追加，是因为 `Session.append` 不允许重入（正在发布另一个 append 时会直接抛错）。

补写出去的载荷就是当初那条 inbox 消息的**原对象**（含 `source.rpcId`、`clientTimeZone`、`id`、
图片附件 `attachmentId`），与 Harness 自己写的 `user/message` 逐字段一致——这是可以安全重放的，
因为它本来就是同一条消息。

## 三条硬约束

- **只写官方事件类型**：绝不 append 插件自定义事件。未知类型会让没装插件的 Harness 拒绝整段历史。
- **用户主动取消的不复活**：`splice.outcome === "canceled"`（删除、替换、DSH 主动清理）一律丢弃。
- **插件绝不影响会话**：每个钩子体都 try/catch；`session/created` 里抛错会让会话创建失败，所以那里只做只读折叠 + 微任务。

## 边界（不吹牛的部分）

| 场景 | 结果 |
| --- | --- |
| 回合因 API 错误 / 压缩失败 / 系统提示词崩溃而失败 | ✅ `turn/end` 后立即补写并 flush |
| DSH 进程被强杀、断电 | ✅ 下次载入会话时由冷启动重放补回 |
| 用户主动取消队列中的消息 | ✅ 永不补写 |
| 回合被中断但消息已 surface | ✅ 不重复（幂等，重启也不会写第二条） |
| 会话文件本身写不进去（磁盘满 / 权限） | ⚠️ 无法保证，会记日志并在后续回合重试，最多 5 次 |
| 会话从此再也没被打开过 | ⚠️ 冷启动抢救不会发生 |

补写是**上下文保全**，不是**重放执行**：被捞回来的消息落在失败回合的 `turn/end` 之后，
模型在下一个回合可以看到它，但不会自动重新触发一轮回答。

## 安装

以下是 manual install 的做法（也可以直接让 `plugin_manager` 的 `install_bundle` 处理）：

```powershell
# 1. 目录联接（<本目录> 换成这个仓库的绝对路径）
New-Item -ItemType Junction \
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-context-preserve" \
  -Target "<本目录>"

# 2. 在 ~/.dsh/profiles/desktop/package.json 里登记
#    dependencies: "@local/dsh-context-preserve": "link:<本目录>"
#    dsh.profile.bundles: 追加 "@local/dsh-context-preserve"
```

登记后**必须重启 DSH**——profile 的 bundle 列表只在启动时读取，刷新页面不够。

## 验证

```powershell
# 单元测试 + 真实日志回归（12 项）
npm test

# 离线扫描任意会话文件，看有没有被吞掉的指令
node tools/scan-session.mjs "$env:USERPROFILE\.dsh\sessions\<cwd-key>\session-<id>\session.v4.jsonl.zstd"
node tools/scan-session.mjs --json <会话文件>     # 机器可读
```

扫描器退出码：`0` 干净，`2` 存在被吞掉的指令，`64` 用法错误。
它按 zstd 帧逐个解压（会话文件是多帧追加，直接整块解压只能读到第一帧）。

运行时诊断：`GET /api/dsh-context-preserve.status`，返回各会话的扫描数、补写数与最后回合。

## 开关

`~/.dsh/dsh-context-preserve.settings.json`（或环境变量 `DSH_CONTEXT_PRESERVE_SETTINGS` 指定的路径）：

```json
{ "enabled": true, "recoverOnLoad": true }
```

- `enabled`：`false` 时完全不动会话。
- `recoverOnLoad`：`false` 时只处理实时失败，不抢救历史遗留。

## 文件

```
index.js                 host 半：历史折叠 + 补写 + 状态路由
cordis.patch.yml         bundle 补丁（插入本插件一行）
tools/scan-session.mjs   离线诊断扫描器（可审计任意会话文件）
test/preserve.test.mjs   10 项行为单测（假 Session，覆盖 claim/cancel/surface/幂等/异常）
test/real-session.test.mjs 2 项真实日志回归（只认 turn 7 那一条，载荷与官方逐字段一致）
```
