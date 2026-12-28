# 构建、核验与兼容性

## 使用预构建包

在仓库根目录用 Node.js 24 或更新版本运行 `npm run verify`，按 [SHA256SUMS](../SHA256SUMS) 核对 29 个文件。此检查无需下载依赖。校验和用于检测文件差异，不能独立证明下载来源。可用 `orca plugin inspect` 核对下表中的 Orca 内容指纹。

| 文件夹 | Orca 内容指纹 |
| --- | --- |
| `packages/markdown-reader` | `fb2e57d294b4d11cdf84972ed5fda79587ea65c5428374fb7327d02efb3c8ad3` |
| `packages/markdown-reader-local` | `8a06489d295d30479d4d461cb26e4a22690e63acb0e3263577d711889bed7da2` |
| `packages/word-a4` | `cf2e104917a4ba09aa8d9e41da9b88baeb97023fe49b901f380b89992feb8d7b` |
| `packages/opencode-metrics` | `1c92c0e3413dcdb7fbb4b38cbd897e744a10a0afd0a84393e3a220774082d089` |

## 从源码复现

在一份干净的检出中运行下列命令。构建会重新生成 `packages/` 下的安装文件并更新校验清单。请勿在作为日常安装来源的目录里直接做构建试验。

```sh
npm run deps
npm run build
npm test
npm run verify
git diff --exit-code -- packages SHA256SUMS
```

根项目提供指标打包工具，两个阅读器各有独立依赖锁。测试使用合成数据与临时用户目录。根目录的构建命令同时生成两种 Markdown 包。在 `plugins/markdown-reader` 中也可用 `npm run build` 单独生成普通版，或用 `npm run build:local` 生成自动配图版。通过本机 Orca CLI 验证时，将示例目录依次换成表中的四个目录。

```sh
orca plugin validate ./packages/markdown-reader
orca plugin check ./packages/markdown-reader
orca plugin inspect ./packages/markdown-reader
```

## 已核验的范围

- macOS，Orca 1.4.309，Node.js 26.13.0。干净目录重新构建后，三个插件的四个包均通过上述 CLI 检查，29 个文件通过校验。104 项 Node 测试通过，覆盖 Markdown 内嵌图片、手动选图、相对路径匹配、读取限制、表格和字体，以及 Word 输入保护和取消、OpenCode 短对话分页、Codex 回退与索引选择、左侧底栏、Token 计数和不完整记录。
- Markdown 自动配图版 0.2.5 在隔离的 macOS 桌面宿主中通过合成文档复核。按实际解码的宽度核对同名图片、中文路径、表格限宽、大图分块和重启后在两个工作区间往返的结果。重复文档、缺图、越界路径和符号链接均保留手动入口。未自动请求测试中的外部图片。
- 旧版回归记录（指标 0.7.5）中，Codex CLI 0.177.1 使用本地模拟回复，接入 Orca 的插件宿主，模拟工作区、名册和存储。两轮命中率依次为 80% 与 40%，撤回第二轮后恢复第一轮的 80% 和同一 TPS。继续回复、再次撤回、全部撤回、重启续聊和同目录另一对话均已复核。
- 会话指标 0.9.0 在 macOS、Orca 1.4.323、Node.js 26.13.0 下重新构建，119 项测试全部通过。四个安装包均通过官方 CLI 检查和 29 项文件校验。覆盖两种运行时的 CLI 路径、会话切换、回退和延迟结算。要求 Orca 1.4.300 及以上，OpenCode 需要支持本机 `--standalone api`。Codex 和原生 Antigravity 的本地读数依赖相应的存储格式。TPS 带有估算误差，部分口径含等待与工具执行时间。
- 会话指标 0.9.2 在 macOS、Orca 1.4.323 下用锁定依赖重新构建。127 项测试通过，无跳过。覆盖 OpenCode 多步骤、进行中、筛选、历史上限、旧快照重算、重载和撤回。四个包通过官方 CLI 校验，29 份文件摘要一致。其余三个包的内容指纹不变。
- 本次公开包检查未覆盖 Windows 真机、完整桌面交互或真实云端账户。HTML 阅读器的实际排版需另做视觉验收，CLI 静态检查不能替代。浏览器复核入口见 [Markdown](../plugins/markdown-reader/scripts/check-canvas.mjs) 和 [Word A4](../plugins/word-a4/test-layout.mjs)。
- 会话指标 0.9.1 在 macOS、Orca 1.4.323、Node.js 26.13.0 下离线重建。123 项测试全部通过，无跳过。新增历史读回、旧快照恢复、跨段补读与容量限制用例。四个包通过官方 CLI 校验，29 份文件摘要一致。其余三个包的内容指纹不变。未在 Windows 真机复测。
