# 权限与数据来源

| 插件 | 执行方式 | 输入与保存内容 |
| --- | --- | --- |
| Markdown | 沙箱界面，读写自己的设置 | 处理打开文件的文本，使用系统已有的字体。复制代码和打开网页链接由用户触发。 |
| Word A4 | 沙箱界面，无额外清单权限 | 从打开文件取得字节，在内存中解压、排版、预览。原文件保持不变。 |
| 会话缓存与速度 | 受信任的 Node.js 工作进程 | 读取工作区、会话状态和本地用量数据，使用插件自身的设置及存储。 |

## 会话指标

该插件以当前用户的系统权限运行。Orca 清单中声明的四项权限是工作区读取、Agent 状态、本插件设置和本插件存储。受信任进程还能调用本地 CLI、读取文件，安装前请审阅[实现](../plugins/opencode-metrics/src/)。

- **OpenCode** 通过本机 OpenCode 2.4 API 读取会话信息和分页消息。消息可能包含正文。采样后只保存用于复算的计数、时间、模型与会话标识等信息。当前工作区中其他活动的会话也可能被后台采样。
- **Codex** 根据选中对话编号，从本地 `state_5.sqlite` 只读查询当前记录路径，核对会话和工作目录，再从 JSONL 提取用量和计时。常规索引找不到该对话时，插件可能再查 Orca 管理的 Codex 运行目录（`codex-runtime-home/home`）下同一编号的索引。已归档、索引锁定或路径校验失败时停止读取。回退后按保留范围恢复读数。当前文件及保留片段的事件读取各有 1 MiB 上限。存储结构改变、路径不匹配或记录过长可能导致缺读。默认无需开启遥测。
- **Antigravity** 原生对话使用 Orca 本机 CLI 和对应的本地日志。估速会在内存中处理已完成的可见回复，用长度与耗时估算。记录缺失时不保证显示，带星号的零值可能来自上游的缺省计数。

右栏分别列出最近一次和会话累计的输入、缓存命中与输出。OpenCode 的输入包含缓存读写，输出包含推理。AGY 状态行按来源原值展示，输入是否包含缓存未标明。只有部分记录时显示已读小计，累计值来自较早快照时会提示。

插件保存数值、采样状态及必要的会话映射，不把对话正文保存在插件存储中。代码不会为测速另发模型请求。可选的 Codex 接收器默认关闭，启用后只监听本机回环地址，接收的日志可能带有其他元数据。需要额外采集时请使用独立的私有目录，避免把指标文件放入 Git。插件包内的采集脚本不会自动改写客户端配置。

## English

Both document viewers run in isolated UI frames. Markdown reads the open document and its own settings. Word A4 processes a copy in memory. Opening an external Markdown link is a user action.

The metrics plugin is a trusted Node.js worker with your OS account's privileges. It can read workspace and agent information, call local CLIs, process OpenCode messages and completed Antigravity replies, and read local usage logs. For Codex it looks up the active file for the selected thread in the local SQLite index. If the thread is missing, it may check the same thread ID in Orca’s managed Codex runtime directory. Archived records, invalid paths and locked indexes block fallback. It stores measurements and identifiers, without retaining message bodies in plugin storage. The optional loopback telemetry listener is off by default. No model calls are needed for measurement.
