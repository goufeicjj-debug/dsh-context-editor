# 上下文编辑器

**每条消息上都有按钮。** 用户气泡下方一行 `复制 / 编辑 / 删除`；助手回复的动作行里一行 `编辑 / 删除`。点开是行内编辑框，内容预填模型当前读到的那段文字，保存即生效。会话标题旁的 **上下文** 按钮打开整体视图：一次看完模型上下文、逐条处理，并在末尾补写新内容。

## 它改的是"上下文"，不是"对话记录"

DSH 的会话日志只追加、不改写。本插件对每条目标消息追加**一条 surface 替换事件**：

```
session.append(type, data, {
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: [被遮蔽的每一个 surface 节点],
})
```

这正是内置压缩（compaction）使用的机制，因此：

- 模型上下文立即变化，下一条提示词按新上下文继续，会话照常进行；
- 原始事件仍在日志里，会话可恢复、可 fork、可导出；
- 界面上方的对话记录读的是**追加来源**事件，所以历史记录不会被抹掉——这是有意为之，避免"删掉用户已经看过的对话"。

消息按钮只带 `messageId`，由 Host 解析回当前 surface 节点。改写会换掉节点本身但消息 id 不变，插件沿 `sourceEventSeqs` 逐层回溯，所以同一条消息连续改写多次仍指向同一个目标。

## 操作

| 节点 | 改写 | 删除 |
| --- | --- | --- |
| 系统提示词（surface 0） | 可改写（`system/message` 原位替换） | 不可删除（框架保护节点 0） |
| 用户提问 | 可改写（新的 `user/message`） | 替换为空 system 墓碑，模型不再看到 |
| 助手回复（无工具调用） | 改写为**上下文注记**（`developer/message`，见下） | 同上 |
| 助手回复（含工具调用） | 不可改写（会切断调用/结果配对） | 可删除，自动连带删除其工具结果 |
| 工具输出 | 可改写内容（只改 content，保留调用配对） | 清空内容，保留配对 |
| 注入上下文 | 可改写 | 可删除 |

被改写的节点会显示 `改写` 徽标；若它只覆盖了一条原文，还提供 **恢复原文**。恢复按**原文角色**落地：被删的助手回复以 `developer/message` 回来，被删的用户提问以 `user/message` 回来。

## 删除带图片 / 文件 / 链接的消息

- **图片与文件**：附件本身不会被销毁（`attachmentId` 指向附件库，原事件也还在），删除只是让模型不再读到它。若 `keepAttachments: true`（默认），替换事件会**带上原消息里的 image / file 块**，模型仍能看图、读文件；此时替换事件必须是 `user/message`（图像只能挂在用户消息上），并带一句说明「这里被删过、附件保留」。
- **链接与文件路径**：正文里的 URL 和路径属于文本，正常会随正文消失。若 `keepLinks: true`（默认），插件会把它们摘出来写进说明，例如
  `［该上下文已被删除］（用户消息 · 55 字 · 附件 2 · 链接 3）；保留：https://example.com/a.png D:\AIdown\note.md`
  这样模型知道原处给过哪些地址，但正文其余内容确实不在上下文里了。
- **不会报错**：替换事件只携带新的 content 与 `sourceEventSeqs`，不触碰附件存储；图片放在 user 消息里，符合 provider 对图像角色的限制。
- 说明文字**不引用被删正文**（初版引用前 30 字，等于把删掉的内容又塞回去，已改掉）。

## 中途插话（对照 WorkBuddy 的两种 Composer 行为）

输入框右侧多一个 **插话** 按钮，点开是一张小便签，两个动作：

| 按钮 | 语义 | 底层 |
| --- | --- | --- |
| 追加到本轮 | 塞进**正在执行**的这一轮，模型不停，下一步就带着你的话继续 | `prompt({ mode: 'steer' })` |
| 打断并发送 | 先停下当前输出，再按你的话继续（方向错了用这个） | 同上 + `cancel({ sessionId })`，取消**不丢待处理 inbox** |

顺序是「先 steer 再 cancel」：消息先进收件箱，取消只结束当前输出，所以插话不会在飞行途中被丢掉。会话空闲时两个按钮都等价于「开新一轮」。

这也正是 WorkBuddy 的两种做法（[对话协作](https://www.workbuddy.ai/docs/zh/ide/User-guide/Collaboration)、[Collaboration](https://www.codebuddy.ai/docs/ide/User-guide/Collaboration)）：

- 「追加此消息，不中断模型输出」→ 追加到本轮；
- 「中断当前输出并发送此消息」→ 打断并发送；
- 它还支持队列消息编辑/排序、「追加未被受理时消息不丢失」——DSH 侧由 `sessionController.updateQueue` 与 inbox 语义承担，本插件不重复实现。

## 窗口里怎么看

删除只作用于**模型上下文**，聊天记录是只追加的历史，因此原消息不会从窗口消失。插件用三种方式把「这条已经不在上下文里了」显示清楚：

| 位置 | 显示 |
| --- | --- |
| 用户气泡 | 整段加删除线并灰化 |
| 助手回复的动作行 | `已从上下文删除` 标签 |
| 上下文行 | **所有删除说明合并成一条**：`已从上下文删除 N 处（点开查看明细）` |

删除说明之所以合并：一段长会话可能删十几条，每条都渲染成一行会把对话刷满。真正的上下文注入（skill、instructions、会话引用等）仍各自一行，可展开看全文。

**删除是按一次就生效的**：按下后该行的 `编辑 / 删除` 换成 `已从上下文删除` + `恢复原文`；对同一条再按删除，Host 直接返回 `already: true`，不追加任何事件。

## 设置

```yaml
config:
  placeholder: true            # 删除后留说明
  placeholderText: '［该上下文已被删除］'
  placeholderMaxChars: 160     # 说明的最大字符数
  keepAttachments: true        # 保留图片/文件附件
  keepLinks: true              # 保留正文里的 URL 与文件路径
  keepLinksMax: 5
```

## 补写（填补）

surface 替换只能换掉一段，无法在中间"插入"。真正的追加走 `surfaceOp: 'append'`：在模型上下文末尾追加一条 `user/message`（source 为 `context-edit`），下一轮请求就能读到。面板底部的「补写」就是它；行内编辑框预填原文，所以"保留原文再补一句"也在同一条消息里完成。

## 墓碑为什么是空 `system/message`

删除需要一个"不产生任何模型消息"的替换节点。`assistant/message` 用不了：框架的
`assertSourceEventReferences()` 明确拒绝 `assistant/message` 携带 `sourceEventSeqs`
（`assistant/message embeds its source stream and cannot carry sourceEventSeqs`），
而 surface 替换**必须**引用全部被遮蔽节点。空内容的 `system/message` 是框架自带的空节点
（DeepSeek 导入包用它占住 surface 节点 0）：`deriveEventMessage()` 返回 null，
Chat 层也只把它按 hidden 渲染，所以模型和对话流里都不留痕迹。

## 一处框架限制

`assistant/message` 事件不允许携带 `sourceEventSeqs`，而 surface 替换要求引用**全部**被遮蔽节点。因此助手回复**无法以助手角色原位替换**。本插件把助手改写落成同一位置的 `developer/message`（上下文注记）：模型读到的仍是改写后的文字，位置不变、配对不乱，代价是角色从"助手"变为"上下文"。

## 席位

| 席位 | 用途 |
| --- | --- |
| `conversation.chat.node#user` | 用户气泡 + 按钮行；内容仍交给 `conversation.chat.user.content` 工厂渲染，并重新声明 `conversation.chat.user.before` 链座，所以气泡外观不变 |
| `conversation.chat.assistant-actions` | 助手回复动作行里的按钮 |
| `conversation.session.header.actions` | 会话标题旁的「上下文」 |
| `shell.overlay` | 整体面板（框架浮层是 click-through，面板自带 `pointer-events:auto`） |

## 写入必须守的两条格式约束

1. **消息事件必须落在一个开着的 turn + step 里**。`system/message`（墓碑）和 `developer/message`（改写注记）都在校验范围内：落在 `turn/end` 之后写，历史加载时会被判为
   `system/message does not match an open turn and step`，整条会话打不开。
   因此每次写入都先看当前 bracket：已开着就直接用，只开着 turn 就补一个 step，全关着就按
   `turn/start → step/start → 写入 → step/end → turn/end` **整批原子提交**（`session.append([...])`），观察者不会看到半截 bracket。
2. **日志文件第一帧只能有 header 一行**，事件放在后续帧里。单帧塞全部内容会被拒：
   `first frame is not exactly one header line`。修复日志时按帧重建，不能只重写文本。

工具输出是例外：`tool/result` 只允许改 content，因此它必须保持原本的 turn/step，只能在**它所属的那一轮还在进行时**改写；回合结束后面板会把该行标为不可改，并给出原因。

`{"op":"selftest"}` 会在最后回放整份日志的 bracket 规则，断言 `log: every message event sits inside an open turn and step`；`{"op":"history","sessionId":...}` 用冷读路径给任意会话做体检（返回 `loaded` 或格式错误原文）。

## 通道

- 面板/按钮 → Host：同源 `POST /dsh-context-editor`，要求 JSON 请求体、自定义请求头 `x-dsh-context-editor`，并拒绝跨源 `Origin`。
- 目标会话必须有活动 Agent；没有时提示先打开该会话。
- 每次改写后调用 `ctx.sessions.flush`，落盘被拒绝会原样报错，不再静默吞掉。
- `{"op":"selftest"}` 会**新建一个临时会话**跑完整链路并归档，用于冒烟，不碰已有对话。
