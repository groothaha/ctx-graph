<p align="center"><img src="docs/media/demo.gif" width="860" alt="从 Backend API 到 Frontend 的一条线：鼠标悬停时显示接下来要传过去的摘要；在 Frontend 发送消息后，更新内容沿着这条线流入"></p>

<h1 align="center">CtxGraph</h1>

<p align="center"><b>把 Claude Code 的对话用线连起来的桌面应用</b><br>
从 A 向 B 画一条箭头，之后你在 B 里发的每条消息都会带上 A 的最新摘要。</p>

<p align="center">macOS 14 及以上 · Windows 和 Linux（测试版）· Claude Code 插件 · 免费开源（MIT）· 本地运行，无需服务器<br>
<a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a> · 简体中文</p>

> 应用界面目前只有英文和韩文（系统语言为韩语时显示韩文，其他情况显示英文），暂无中文界面。

---

把工作拆到多个 Claude Code 对话里——一个做后端，一个做前端，一个做设计评审——结果总要花时间把另一个窗口里定下的事情再解释一遍。CtxGraph 把这些对话连成一张图：

- **A → B** —— 在 B 里发消息时，Claude 也会收到 A 的最新摘要（第一次是完整摘要，之后只有变化的部分）。
- **A ⇄ B** —— 双向共享上下文。
- 看一眼线就知道 B 是否已经知道 A 刚定下的事：B 端的连接点是实心的表示已是最新，黄色的线表示有新摘要在等待。

它内置终端，可以在图旁边打开任意对话，接着工作。在 Mac 上是原生 SwiftUI 应用；在 Windows 和 Linux 上是一个拥有相同的图、箭头和摘要的新应用（Rust + Tauri）。如果只需要连接，[Claude Code 插件](#安装)不用应用就能提供连接和 `/ctx`。

## 工作原理

```
 对话 A ──(一轮结束)──▶ Haiku 摘要 v3 ──(你在 B 发下一条消息)──▶ 对话 B
     Stop 钩子：安排生成摘要          UserPromptSubmit 钩子：作为额外上下文注入
```

1. CtxGraph 会在 `~/.claude/settings.json` 中添加几个 [Claude Code 钩子（hooks）](https://docs.claude.com/en/docs/claude-code/hooks)（添加前会先备份原文件，也不会动你的其他钩子）。
2. **发送**上下文的对话结束一轮后，后台任务会等它安静 20 秒（且距上次摘要至少 2 分钟），再用 **Claude Haiku** 更新摘要——走的是你自己的 Claude Code 登录（`claude -p`），只合并新增的消息。
3. 在**接收**上下文的对话里发消息时，钩子会把还没收到的摘要作为额外上下文加进去：第一次是完整摘要，之后只有增量。聊天界面里什么都不会出现，只是 Claude 知道了。

不向任何地方发送的对话不会被摘要。也没有服务器：应用和钩子共用一个 SQLite 文件。

## 和其他工具有什么不同

| | 做什么 | CtxGraph 则是 |
|---|---|---|
| [claude-mem](https://github.com/thedotmack/claude-mem) 等记忆插件 | 记录每一次会话，并自动把相关记忆带进之后的会话 | 只沿着你画的箭头，连接正在进行的对话。接收方只收到上次之后变化的部分，每条线都能看出它是否已是最新。记住过去和连接现在，可以一起用。 |
| Claude Code 的 [agent teams](https://code.claude.com/docs/en/agent-teams)（实验功能） | 一个主会话为某项任务启动队友，队友共用任务列表并互相发消息 | 连接你已有的对话——不管何时开始、在哪个文件夹——并按你的需要一直连着。 |
| [GraphCode](https://github.com/scgopi/GraphCode) | 把智能体会话作为循环图来运行；边在多个智能体 CLI 之间交接工作、发送消息或启动会话 | 不做编排：箭头传递的是上下文，不是任务。目前只支持 Claude Code。 |
| 会话管理工具——Claude Code 桌面应用、[Conductor](https://www.conductor.build)、[Nimbalyst](https://nimbalyst.com)、[Claude Squad](https://github.com/smtg-ai/claude-squad) | 并排运行多个会话，通常每个会话一个 git worktree | 关心的是这些会话彼此知道什么。它也有终端，但重点是箭头。 |

## 安装

### Claude Code 插件（任何系统，不用应用）

不用桌面应用，只要连接和 `/ctx`。在 Claude Code 里：

```
/plugin install ctxgraph --marketplace groothaha/ctx-graph
```

（Claude Code 2.1.275 之前的版本：先 `/plugin marketplace add groothaha/ctx-graph`，再 `/plugin install ctxgraph@ctx-graph`。）

然后在任意对话里：`/ctx link <名称>` 和另一个对话双向共享上下文，`/ctx from <名称>` 拉取它的上下文，`/ctx links` 列出所有连接以及接收方是否已是最新。第一次运行命令时，会从本仓库的 Releases 下载适合你系统的 `ctxgraph` CLI（约 8 MB）；只有它的 SHA-256 与插件里固定的值一致时，插件才会运行它。支持 macOS、Linux（x86_64）和 Windows（x64，需要 Git Bash——Claude Code 在 Windows 上的默认 shell）。想看图时可以之后再装应用：两者使用同一份数据，应用的钩子开着时，插件的钩子不会做任何事。

### Mac

**要求：** macOS 14 及以上、[Claude Code](https://claude.com/claude-code)、Python 3.9 及以上（macOS 开发者工具自带的 `python3` 就够了——如果没有，应用会引导你安装）。

**方式 1 —— 下载。** 从 [Releases](https://github.com/groothaha/ctx-graph/releases) 下载 `CtxGraph-<版本>.zip`，解压后把 `CtxGraph.app` 移到“应用程序”文件夹。
CtxGraph **没有经过 Apple 公证**（公证需要付费的开发者账号），所以第一次打开时 macOS 会阻止。打开 **系统设置 → 隐私与安全性**，向下滚动，点 **仍要打开**；或者运行：

```sh
xattr -dr com.apple.quarantine /Applications/CtxGraph.app
```

**方式 2 —— Homebrew。** 是同一个应用，首次打开也需要同样的步骤：

```sh
brew install --cask groothaha/tap/ctxgraph
```

**方式 3 —— 从源码构建**（不会出现 Gatekeeper 提示，大约 1 分钟）。推荐使用 **Xcode**：[`.xcode-version`](.xcode-version) 里的版本就是 CI 构建所用的版本，Xcode 15 及以上一般都可以。只装 Command Line Tools 也能构建。

```sh
git clone https://github.com/groothaha/ctx-graph && cd ctx-graph
./build.sh            # → ~/Applications/CtxGraph.app
```

`build.sh` 会先检查所需环境（macOS 14 及以上、Command Line Tools、Swift 5.9 及以上、Python、Claude Code），缺少 Command Line Tools 时会询问是否安装。只想检查可以运行 `./build.sh --check`。如果构建失败（例如最新 SDK 需要的插件不在 Command Line Tools 里），它会改用已安装的 Xcode 和较旧的 SDK 重试，仍不行时会询问是否改为安装预先构建好的应用（`./build.sh --prebuilt` 直接安装）。详见 [DEVELOPMENT.md 的 Building 一节](docs/DEVELOPMENT.md#building)（英文）。

### Windows 和 Linux（测试版）

0.2.0 新增。每次改动后 CI 都会在 Windows 和 Ubuntu 上安装它，并让连起来的对话实际跑一遍，但它在真实电脑上用得还不多。遇到问题请提 [Issue](https://github.com/groothaha/ctx-graph/issues)。暂时还没有：分屏、竖排标签页、通知。

**要求：** [Claude Code](https://claude.com/claude-code)。不需要 Python。

- **Windows 10/11 (x64)：** 从 [Releases](https://github.com/groothaha/ctx-graph/releases) 下载 `CtxGraph_<version>_x64-setup.exe` 并运行。它只为当前用户安装，不需要管理员权限。安装程序还没有代码签名，SmartScreen 可能会显示"Windows 已保护你的电脑"：点 **更多信息 → 仍要运行**。
- **Linux（x86_64，glibc 2.35 及以上——Ubuntu 22.04、Debian 12 及更新版本）：** `.deb`（`sudo apt install ./CtxGraph_<version>_amd64.deb`）或 AppImage（`chmod +x CtxGraph_<version>_amd64.AppImage` 后运行；需要 `libfuse2`，Ubuntu 24.04 上是 `libfuse2t64`）。

它会自动更新：有新版本时，先用项目的签名密钥校验下载的文件，再显示 **Update and restart**（Settings → Updates）。从源码构建见 [The cross-platform app](docs/DEVELOPMENT.md#the-cross-platform-app-cratesctxgraph-app)（英文）。

## 首次运行

<img src="docs/media/onboarding.png" width="720" alt="首次运行清单：找到 Claude Code、开启上下文连接、拖入两个对话并连起来">

空白的图会带你完成三步：找到 `claude`，建议你 **Turn on context linking**（安装钩子——随时可以在 Settings → Claude Code 里关闭），然后从左侧边栏把两个对话拖到画布上。

## 使用方法

<img src="docs/media/graph.png" width="860" alt="有四个对话的图。鼠标悬停在从 Backend API 到 Frontend 的线上时，会显示 Frontend 下一条消息将带上的三处变化">

- **添加对话** —— 从侧边栏拖过来，或者右键点击画布空白处 → *Add Conversation Here*。
- **连接** —— 把卡片上的 ⊕ 拖到另一张卡片上（也可以从卡片右键拖动）。反方向再拖一次就是 ⇄。点击箭头可以改接任意一端、反转方向或删除。
- **看懂连线** —— 线上的折角符号（›）指向上下文流动的方向。灰色的线、接收端连接点为实心，表示*已是最新*；黄色的线、接收端连接点为空心，表示新摘要正在等待接收方的下一条消息。虚线表示摘要已排队或正在生成，红色表示失败。
- **速览** —— 鼠标悬停在箭头上，可以看到接下来要传过去的内容（或上一次传过去的内容）。
- **预览** —— 接收方对话的检查器里会显示它下一条消息实际会带上的完整文字。
- **继续工作** —— 双击卡片，在右侧终端里继续这个对话（`claude --resume`）。内置标签页、分屏（⌘D）和竖排标签列表，退出应用后终端仍在运行。
- **工作区** —— 把图和终端布局分成多套（⌘1…9）。同一个对话可以放在多个工作区里，连线也可以跨工作区。
- **在 Claude Code 里** —— 输入 `/ctx`（应用或插件会安装这个技能）：`/ctx from <名称>` 拉取另一个对话的上下文，`/ctx to <名称>` 把这个对话的上下文发出去，`/ctx link <名称>` 双向共享，`/ctx links` 列出所有连接。

更多内容见[指南](docs/GUIDE.md)（英文）——箭头状态、终端、工作区、模型和快捷键。

## 隐私与费用

- 一切都留在你的电脑上：对话记录从 `~/.claude/projects` 读取，图保存在 CtxGraph 的数据文件夹（Mac `~/Library/Application Support/CtxGraph/`，Windows `%APPDATA%\CtxGraph`，Linux `~/.local/share/ctxgraph`）。没有遥测，也不需要账号。
- 唯一发出去的是摘要请求，通过你自己的 Claude Code 登录发给 Anthropic——所以**会计入你的 Claude Code 用量**（在 Settings → Claude Code 里可以看到今天和本周跑了多少次摘要）。也可以把摘要模型换成 API 密钥（Anthropic、OpenRouter 或任何兼容 Anthropic 的接口）。
- 只有带出向箭头的对话才会被摘要，而且只处理新消息。
- Windows 和 Linux 版会在启动时和每天一次向 GitHub 查询最新版本，可以在 Settings → Updates 里关闭。插件每个版本从 GitHub 下载一次 CLI，除此之外不会联网查询。
- 应用内终端里的 Claude Code 会照常询问权限。*Run Claude without permission prompts*（`--dangerously-skip-permissions`）需要你自己在 Settings → Terminal 里打开。

## 关闭

Settings → Claude Code → **Turn off (remove hooks)**。只会移除 CtxGraph 的钩子，你的其他钩子和设置保持不变。也可以在终端里运行：

- Mac：`python3 -I ~/Library/Application\ Support/CtxGraph/bin/ctxgraph.py uninstall-hooks`
- Windows：`%APPDATA%\CtxGraph\bin\ctxgraph.exe uninstall-hooks`
- Linux：`~/.local/share/ctxgraph/bin/ctxgraph uninstall-hooks`

插件：`/plugin disable ctxgraph@ctx-graph`（或 `/plugin uninstall ctxgraph@ctx-graph`）。

要彻底删除，再删掉数据文件夹即可（插件的 CLI 也在里面）。在 Windows 和 Linux 上，请先关闭再卸载应用：钩子程序放在数据文件夹里，应用删掉后 Claude Code 仍会继续调用它。

## 常见问题

**支持 Codex、Gemini CLI 或 Cursor 吗？** 不支持——CtxGraph 是为 Claude Code 做的（用到它的钩子、对话记录和 `--resume`）。OpenRouter 或其他兼容 Anthropic 的 API 上的模型可以用，因为它们是在 Claude Code 里运行的。

**为什么用钩子而不是 MCP 服务器？** 钩子会在每条消息时自动注入上下文；如果做成工具，就得由 Claude 决定要不要调用。

**会拖慢 Claude Code 吗？** 对不在图里的对话，钩子大约 45 毫秒就结束。摘要在一轮结束后于后台运行。

**支持 Windows / Linux 吗？** 从 0.2.0 起以测试版支持，见[安装](#安装)。

**用插件还是应用？** 插件提供连接和 `/ctx`。应用在此之上加了可以查看和编辑的图、线的状态和预览，以及内置终端。两者使用同一份数据，可以一起用。

## 文档

- [指南](docs/GUIDE.md) —— 应用的全部功能和快捷键（英文）
- [开发](docs/DEVELOPMENT.md) —— 架构、构建、测试、隔离测试环境、本地化、发布（英文）

## 许可证

MIT —— 见 [LICENSE](LICENSE)。包含 [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)（MIT）和 [D2Coding](https://github.com/naver/d2codingfont) 字体（SIL OFL 1.1）；见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
