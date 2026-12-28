# Orca Enhance

三个独立的 Orca Desktop 插件，按需安装。界面以中文为主。

[下载 ZIP](https://github.com/CASTAR001/orca-enhance/archive/refs/heads/main.zip) · [权限与数据来源](docs/privacy.md) · [构建与验收](docs/verification.md) · [English](#english)

| 插件 | 版本 | 使用方式 |
| --- | --- | --- |
| Markdown 增强阅读 · [普通版](packages/markdown-reader/) / [自动配图版](packages/markdown-reader-local/) | 0.2.5 | 在 Markdown 文件工具栏选「文件增强阅读」。支持内嵌图片、本地配图、表格列宽调整、中英文字体、代码块和 Diff。 |
| [Word A4 分页](packages/word-a4/) | 0.1.0 | 打开 DOCX，以 A4 纸张预览纵向和横向页面。可选适合宽度或 100% 显示。 |
| [会话缓存与速度](packages/opencode-metrics/) | 0.9.2 | 需要 Orca 1.4.300 或更新版本。左侧底栏显示缓存命中率和近似 TPS，单击刷新，3 秒内再点打开右栏并重新读取，对照最近和累计的输入、缓存命中与输出 Token。 |

需要跨对话的私有检查点、文件夹协作或任务交接，可以单独使用 [Orca Loop](https://github.com/CASTAR001/orca-loop)。上面三个插件均可独立使用。

## 安装一个插件

1. 下载并解压仓库。要安装的文件在 **`packages/`** 下，每个子目录都是一个完整包。请保留整个目录，包含其中的许可证和依赖声明。
2. 在 Orca 桌面版的设置中启用插件功能。打开终端，进入解压后的仓库根目录，选择下面的命令之一。安装预构建包无需 Node.js。
3. 先检查来源和访问范围。Orca 如果要求批准，核对版本及权限后按它本次返回的命令操作。自动配图版和会话指标包含以当前系统用户权限运行的代码，详见[数据说明](docs/privacy.md)。

**Markdown 两个版本只选一个。** 两者使用同一插件 ID，后安装的版本会替换先前版本。

普通版在沙箱中运行。点击「选择配图」一次选取多张本地图片。

```sh
orca plugin install ./packages/markdown-reader --environment local
```

自动配图版需要信任本地工作进程并允许读取工作区。打开已保存的 Markdown 文件时，会尝试自动显示相对路径图片。例如 `docs/guide.md` 中的 `![示意图](../assets/chart.png)` 指向同一工作区的 `assets/chart.png`。无法定位时仍可手动选择。

```sh
orca plugin install ./packages/markdown-reader-local --environment local
```

**Word A4 分页**

```sh
orca plugin install ./packages/word-a4 --environment local
```

**会话缓存与速度**

```sh
orca plugin install ./packages/opencode-metrics --environment local
```

在 macOS 上若命令不在 PATH，可用 `/Applications/Orca.app/Contents/Resources/bin/orca` 替换 `orca`。Windows 可使用 Orca 随附的 `orca.exe`。用 `orca plugin list --environment local` 查看状态。也可以先执行 `orca plugin inspect ./packages/opencode-metrics` 查看包指纹。

**更新前请核对已有安装。** 目录安装使用 `local.<插件 ID>`。如果已经装过同名本地版，安装会更新原插件。建议先保留旧版文件夹，遇到问题可在设置中停用，再从旧目录安装。本仓按链接分享，更新时需重新下载并安装所需的包。

## 使用限制

- Markdown 视图仅用于文件预览，表格宽度在当前视图中生效。不会修改 Markdown 文件或聊天消息。支持 PNG、JPEG、GIF、WebP 和 AVIF。两版都将外部图片显示为链接，点击后才打开。含空格的本地路径建议使用 `![示意图](<assets/示意 图.png>)`。
- Word 插件在内存副本上改用 A4 尺寸。字体、复杂浮动对象或 Word 专用功能可能影响分页，打印前请核对原文档。
- 多条会话同时空闲时，底栏可能显示最近活跃的一条。在右栏固定对话可明确选择目标。OpenCode 和 Codex 的「已完成回合」单独显示上一轮的末次请求命中率、当时累计命中率和含等待的平均 TPS。展开可查看更早记录，最多 32 轮。OpenCode 还展示整轮加权命中率和生成 TPS，部分记录可点「读取更多历史」。Codex 可点「补读更早回合」。Codex 回退时会尝试恢复保留轮次的指标。记录不全时右栏显示「已读小计」，横线表示没有可核实的计数。不同客户端对 TPS 的估算口径有差异。

## English

[Download the ZIP](https://github.com/CASTAR001/orca-enhance/archive/refs/heads/main.zip) and extract it. Each directory in [packages](packages/) is a standalone local plugin. Run one of the commands above from the extracted folder. The interfaces are primarily in Chinese.

Choose one Markdown 0.2.5 build. Both use the same plugin ID. The sandboxed `markdown-reader` supports manual selection of local images. The optional `markdown-reader-local` runs a trusted Node.js worker with your OS account's access to locate saved documents and load relative images. Both display embedded images and leave external images as links.

The Markdown reader provides resizable columns, font controls and code previews. Word A4 previews a copy of DOCX files. Metrics 0.9.2 requires Orca 1.4.300 or newer. The left status bar shows cache hit rate and estimated speed. Click once to refresh and again within three seconds to compare recent and cumulative input, cached and output tokens in the sidebar. For OpenCode and Codex, the sidebar also shows up to 32 completed turns with the final request hit rate, cumulative hit rate and approximate TPS including waits. OpenCode also shows the token-weighted hit rate for each turn and the generation rate when available. The worker uses local agent records. It runs with your user account's access. Review [data access](docs/privacy.md#english) before approving. For cross-session checkpoints and handoffs, see [Orca Loop](https://github.com/CASTAR001/orca-loop).

展开右栏「指标状态」可核对会话匹配、来源、采样时间和数据完整性。Codex 有可靠记录时显示上下文占用和首字延迟。只有分别取得对应时段，才会同时列出生成速度和含等待的回合均速。

## 源码与许可

[插件源码](plugins/) · [指标基础模块](lib/metrics-core/) · [构建及测试方法](docs/verification.md) · [MIT](LICENSE)

各包保留上游著作权与许可声明。Markdown 使用的依赖列在 [第三方声明](packages/markdown-reader/THIRD_PARTY_NOTICES.txt)；Word 依赖 [ooxml-pages](packages/word-a4/LICENSE-ooxml-pages) 和 [zip.js](packages/word-a4/LICENSE-zip.js)；流式速度估计保留 [session-metrics 的第三方声明](session-metrics/THIRD_PARTY_NOTICES.txt)。
