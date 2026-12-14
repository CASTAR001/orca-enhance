# 构建、核验与兼容性

## 使用预构建包

在仓库根目录用 Node.js 24 或更新版本运行 `npm run verify`，按 [SHA256SUMS](../SHA256SUMS) 核对 22 个文件。此检查无需下载依赖。校验和用于检测文件差异，不能独立证明下载来源。以下是本次发布的 Orca 内容指纹，可用 `orca plugin inspect` 核对。

| 文件夹 | Orca 内容指纹 |
| --- | --- |
| `packages/markdown-reader` | `80978f64190874ec87760b1ab09d515085ee66f36890e8eef7aa207609d57763` |
| `packages/word-a4` | `cf2e104917a4ba09aa8d9e41da9b88baeb97023fe49b901f380b89992feb8d7b` |
| `packages/opencode-metrics` | `ace6bddfc14bc59c9193daafdb1cbe416ff08f01cb6117d8723b6bb72ec0b099` |

## 从源码复现

在一份干净的检出中运行下列命令。构建会重新生成 `packages/` 下的安装文件并更新校验清单。请勿在作为日常安装来源的目录里直接做构建试验。

```sh
npm run deps
npm test
npm run build
npm run verify
git diff --exit-code -- packages SHA256SUMS
```

根项目提供指标打包工具，两个阅读器各有独立依赖锁。测试使用合成数据与临时用户目录。通过本机 Orca CLI 验证包时，对三个插件目录分别执行以下命令。

```sh
orca plugin validate ./packages/markdown-reader
orca plugin check ./packages/markdown-reader
orca plugin inspect ./packages/markdown-reader
```

## 已核验的范围

- macOS，Orca 1.4.309，Node.js 26.13.0。干净目录重新构建后，三个包均通过上述 CLI 检查，22 个文件通过校验。88 项 Node 测试通过，覆盖 Markdown 表格和字体、Word 输入保护和取消、OpenCode 短对话分页、Codex 回退与索引选择、左侧底栏、Token 计数和不完整记录。
- 旧版回归记录（指标 0.7.5）中，Codex CLI 0.177.1 使用本地模拟回复，接入 Orca 的插件宿主，模拟工作区、名册和存储。两轮命中率依次为 80% 与 40%，撤回第二轮后恢复第一轮的 80% 和同一 TPS。继续回复、再次撤回、全部撤回、重启续聊和同目录另一对话均已复核。
- 会话指标 0.8.0 要求 Orca 1.4.300 及以上。OpenCode 需要兼容 2.4 的本机 API。Codex 和原生 Antigravity 的本地读数依赖相应的存储格式。TPS 带有估算误差，部分口径含等待与工具执行时间。
- 本次公开包检查未覆盖 Windows 真机、完整桌面交互或真实云端账户。HTML 阅读器的实际排版需另做视觉验收，CLI 静态检查不能替代。浏览器复核入口见 [Markdown](../plugins/markdown-reader/scripts/check-canvas.mjs) 和 [Word A4](../plugins/word-a4/test-layout.mjs)。
