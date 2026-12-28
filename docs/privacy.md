# 权限与数据来源

| 插件 | 执行方式 | 输入与保存内容 |
| --- | --- | --- |
| Markdown 普通版 | 沙箱界面，读写自己的设置 | 处理打开文件的文本和用户选择的配图，使用系统已有的字体。 |
| Markdown 自动配图版 | 隔离编辑器和受信任的 Node.js 工作进程 | 在普通版基础上读取工作区信息，匹配本地文档并按相对路径读取图片。 |
| Word A4 | 沙箱界面，无额外清单权限 | 从打开文件取得字节，在内存中解压、排版、预览。原文件保持不变。 |
| 会话缓存与速度 | 受信任的 Node.js 工作进程 | 读取工作区、会话状态和本地用量数据，使用插件自身的设置及存储。 |

## Markdown 配图

两版都能显示内嵌图片。手动选图时只在当前页面使用所选图片，重新渲染或关闭时释放。外部图片不会自动下载，点击链接才交给 Orca 打开。原始 HTML 保留为文字。

自动配图版声明 `settings:own` 和 `workspace:read`。受信任的 Node.js 工作进程以当前系统用户权限运行。下面的读取范围由[插件代码](../plugins/markdown-reader/src/image-worker.mjs)限制。只需要手动选图时建议安装普通版。

- 只有页面含候选相对路径时才发起匹配。编辑器向本机工作进程发送工作区提示、文档摘要、长度、行数和图片引用。工作进程通过 Orca 确认当前本机工作区，在其中按大小筛选 Markdown 文件，读取候选正文并比对 SHA-256。插件不上传文档，不建立持久索引，也不在后台轮询。
- Orca 的自定义编辑器未直接提供文档路径，所以只在搜索范围内找到唯一匹配时使用其目录。跳过隐藏项、常见依赖和构建目录，以及名称以 `private-` 或 `private_` 开头的文件和目录。每次最多检查 512 个目录、12,000 个条目、24 份候选正文和 4 MiB 候选内容。遍历时间预算为 2.2 秒。
- 未保存的改动、重复文档、超出搜索预算都可能需要手动选图。搜索范围外的同文副本无法区分。工作区外的路径、绝对路径、符号链接和硬链接不会自动加载。每页最多尝试 40 个路径，单图上限 8 MiB，累计 24 MiB。读取所需的临时标识保留约 30 秒。

## 会话指标

该插件以当前用户的系统权限运行。Orca 清单中声明的四项权限是工作区读取、Agent 状态、本插件设置和本插件存储。受信任进程还能调用本地 CLI、读取文件，安装前请审阅[实现](../plugins/opencode-metrics/src/)。

- **OpenCode** 通过本机 OpenCode 的独立 API（已验证 2.6.7） 读取会话信息和分页消息。消息可能包含正文。采样后只保存用于复算的计数、时间、模型与会话标识等信息。当前工作区中其他活动的会话也可能被后台采样。
- **Codex** 根据选中对话编号，从本地 `state_5.sqlite` 只读查询当前记录路径，核对会话和工作目录，再从 JSONL 提取用量和计时。常规索引找不到该对话时，插件可能再查 Orca 管理的 Codex 运行目录（`codex-runtime-home/home`）下同一编号的索引。已归档、索引锁定或路径校验失败时停止读取。回退后按保留范围恢复读数。先读最近 1 MiB，按需扩至 8 MiB。撤回后读取保留前缀另有合计 8 MiB 上限。冷启动只有本轮读数时可额外往前查一段，每次手动补读同样最多 8 MiB。插件按文件身份摘要保存至多 32 份完成快照，每份最多附 32 轮的结束时间、末次及累计命中率、平均 TPS 和一个补读位置。恢复前重新核实当前记录。快照不保存消息、明文路径和会话标题。存储结构改变、路径不匹配或记录过长可能导致缺读。默认无需开启遥测。
- **Antigravity** 原生对话使用 Orca 本机 CLI 和对应的本地日志。估速会在内存中处理已完成的可见回复，用长度与耗时估算。记录缺失时不保证显示，带星号的零值可能来自上游的缺省计数。

右栏分别列出最近一次和会话累计的输入、缓存命中与输出。OpenCode 的输入包含缓存读写，输出包含推理。AGY 状态行按来源原值展示，输入是否包含缓存未标明。只有部分记录时显示已读小计，累计值来自较早快照时会提示。

OpenCode 在已有快照内附带最多 32 个完整回合的数值，包括结束时间、缓存命中率和两种 TPS。有可用明细时可从旧快照恢复。只读到部分会话时显示已读范围，手动补读上限为 4,000 条消息。

插件保存数值、采样状态及必要的会话映射，不把对话正文保存在插件存储中。代码不会为测速另发模型请求。可选的 Codex 接收器默认关闭，启用后只监听本机回环地址，接收的日志可能带有其他元数据。需要额外采集时请使用独立的私有目录，避免把指标文件放入 Git。插件包内的采集脚本不会自动改写客户端配置。

## English

Both viewers use isolated UI frames. Word A4 processes a copy in memory. The standard Markdown build handles the open document, its own settings and manually selected images. External images stay as links.

The optional Markdown build adds a trusted Node.js worker with your OS account's privileges. When the page contains relative image references, the worker searches the current local workspace and reads candidate Markdown files to match the document by content. It tries to read referenced images relative to a unique match. Identical copies outside the search scope can be ambiguous. The worker keeps no persistent index and does not upload files. The plugin code enforces these limits.

The metrics plugin is a trusted Node.js worker with your OS account's privileges. It can read workspace and agent information, call local CLIs, process OpenCode messages and completed Antigravity replies, and read local usage logs. For Codex it looks up the active file for the selected thread in the local SQLite index. If the thread is missing, it may check the same thread ID in Orca’s managed Codex runtime directory. Archived records, invalid paths and locked indexes block fallback. It stores measurements and identifiers, without retaining message bodies in plugin storage. Codex can restore up to 32 verified numeric checkpoints keyed by a digest of file identity. Each checkpoint can include up to 32 completed turns (time, hit rates and average TPS) and a read offset. A cold start with no history or a manual request can read an extra page of up to 8 MiB. Large or incomplete turns may leave gaps. OpenCode snapshots include up to 32 completed turns with timestamps, hit rates and speeds. A manual history read is capped at 4,000 messages. The optional loopback telemetry listener is off by default. No model calls are needed for measurement.
