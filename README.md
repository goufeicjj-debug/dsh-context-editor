# dsh-context-editor

**编辑或删除模型真正读到的内容，而不破坏会话。** 外加 WorkBuddy 式的执行中插话。

[DeepSeek Harness](https://github.com/deepseek-ai)（DSH）插件。每条消息上都有按钮：改写、删除、恢复；输入框旁边有「插话」：执行中追加要求，或直接打断当前输出。

```
npm / GitHub 安装 →  插件管理 → Add plugin → 选这个目录
```

## 安装

```bash
git clone https://github.com/goufeicjj-debug/dsh-context-editor.git
```

然后在 DSH：**设置 → 插件 → 添加插件（Add plugin）→ 选择这个目录**。

装好后：

- 用户气泡下方出现 `复制 / 编辑 / 删除`，助手回复动作行出现 `编辑 / 删除`；
- 会话标题旁出现「上下文」，打开整体面板；
- 输入框右侧出现「⚡插话」。

新增客户端席位后需要刷新一次窗口（F5）。重复安装同名包前，先在插件页移除旧版本。

## 它解决什么

模型上下文里塞进了不该留的东西 —— 一条发错的消息、一段跑偏的助手回复、几十 KB 的无关工具输出。删掉它，但**不要**因此把整段对话推倒重来：

- 删掉的只是**模型看到的内容**，聊天记录还在、日志还在、会话能继续；
- 删错了可以**恢复原文**；
- 删不掉的（系统提示词、压缩摘要）会明确告诉你为什么。

## 机制

DSH 的会话日志是 append-only 的。任何"删除"都只能是**一条新的替换事件**：

```js
session.append(type, data, {
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: [被遮蔽的每一个 surface 节点],
})
```

这正是内置压缩（compaction）走的通道。区别是：压缩换上一段摘要（还占 token），本插件换上一条**说明**（默认 `［该上下文已被删除］（用户消息 · 12 字）`），模型据此知道"这里删过东西"，但不会读到被删的正文。

| 你看到 | 模型看到 |
|---|---|
| 删掉的用户消息仍在聊天记录里（历史就是历史） | 那个位置只剩一条删除说明 |
| 助手回复原样保留 | 改写后是同一位置的上下文注记 |

## 功能

**消息按钮**

- 用户气泡下方：`复制 / 编辑 / 删除`
- 助手回复动作行：`编辑 / 删除`
- 被改写且只覆盖一条原文时：`恢复原文`

**整体面板**：会话标题旁的「上下文」，一次看完模型可见的每一条，末尾可「补写」一段新上下文。

**删掉的在窗口里怎么显示**

删除只改模型上下文，聊天记录是只追加的历史。所以窗口里：用户气泡被划掉并灰化，助手回复的动作行标 `已从上下文删除`，所有删除说明**合并成一条** `已从上下文删除 N 处（点开查看明细）`——不会一条一条刷满对话。按一次删除就生效，该行随即只剩「恢复原文」，再按也不会重复写入。

**插话（对照 WorkBuddy）**

输入框右侧的「⚡插话」：

| 按钮 | 行为 |
|---|---|
| 追加到本轮 | 塞进正在执行的那一轮，模型不停（`prompt({mode:'steer'})`） |
| 打断并发送 | 先停当前输出，再按你的话继续（同上 + `cancel`，取消不丢 inbox） |

DSH 的 steer 只在"下一个 step"生效，单步回答没有下一个 step 就只能等本轮结束 —— 「打断」把这一轮直接结束，插话立刻生效。

## 设置

```yaml
config:
  placeholder: true            # 删除后留说明
  placeholderText: '［该上下文已被删除］'
  placeholderMaxChars: 160
  keepAttachments: true        # 保留图片/文件附件（引用不销毁，模型仍能读到）
  keepLinks: true              # 把正文里的 URL / 文件路径摘进说明
  keepLinksMax: 5
```

## 已知边界

- **助手改写会落成上下文注记**：`assistant/message` 事件不允许携带 `sourceEventSeqs`，所以助手内容无法以助手角色原位替换；内容与位置都保留，角色变成 `developer`。
- **工具输出只能在其所属回合进行中改写**：`tool/result` 只允许改 content 且必须保持 turn/step，回合结束后会明确拒绝。
- **系统提示词可改写、不可删**：框架保护 surface 节点 0。
- **压缩摘要不可按条改动**：它覆盖整段历史，强行改会把摘要替换成一条旧消息，已加保护。
- **缓存**：前缀缓存按完整前缀匹配，删除点之后必然失配一次（占位形状改变不了这点）；删末尾几乎无损，批量删除可把多次分叉压成一次。
- **不含文件回退**：WorkBuddy 的检查点能连带回滚工作区文件，DSH 插件层没有对应 API。

## 开发

```powershell
# Host 侧纯逻辑（真实 dsh-session，进程内独立会话，不碰任何真实对话）
$env:ELECTRON_RUN_AS_NODE=1; & $env:DSH_NODE_EXECUTABLE test\synthetic.mjs

# 客户端渲染（假 React，直接调组件）
node test\client-harness.mjs

# 发版自检（不需要运行中的 DSH）
node test\release-check.mjs

# 以下需要运行中的 DSH，把端口换成自己的
node test\matrix.mjs       http://127.0.0.1:<port>   # 9 个删除场景
node test\marks-probe.mjs  http://127.0.0.1:<port>   # 删除幂等 / 窗口标记
node test\token-cost.mjs   http://127.0.0.1:<port>   # 删除的 token 代价
node test\steer-probe.mjs  http://127.0.0.1:<port>   # 插话 / 打断
node test\cache-probe.mjs  http://127.0.0.1:<port>   # 缓存实测
```

所有 HTTP 场景都会**新建临时会话**、跑完归档，不触碰既有对话。

- 合成套件 69/69
- 客户端 15/15
- 删除场景矩阵 101/101
- 真机 selftest 21/21
- 插话真机 7/7
- 窗口标记 11/11
- 发版自检 33/33

## 许可

MIT
