# Cursor Auto Talk

让 Cursor 里 AI 的回复自动朗读出来：微软 Edge 神经网络语音（免费、无需 Key、不依赖 Cursor 后端），
断网或合成失败时回退系统语音。Windows / macOS 可用（Linux 尽力支持）。

朗读不消耗模型 token —— 触发源完全在模型之外，内容不进入对话上下文。

## 仓库结构

| 目录 | 内容 |
| --- | --- |
| [`cursor-auto-tts/`](cursor-auto-tts/README.md) | Cursor 扩展本体：接收文本 → 合成语音 → 播放音频。详细配置、排错见该目录的 README |
| [`mcp/`](mcp/server.js) | 零依赖 MCP 服务器，提供 `speak(text)` 工具，让模型自己朗读（可选，会产生 token 成本） |

## 安装

### 方式一：安装仓库里打包好的扩展（推荐，不需要 Node.js）

仓库自带打包好的 `cursor-auto-tts/cursor-auto-tts-0.2.0.vsix`，下载后直接安装：

下载地址：<https://github.com/flying-spider/cursor-auto-talk/raw/main/cursor-auto-tts/cursor-auto-tts-0.2.0.vsix>
（浏览器里打开会直接下载；也可以用 `git clone` 后从本地文件安装）

**Windows**

1. 下载 `cursor-auto-tts-0.2.0.vsix`，例如保存到 `D:\下载\cursor-auto-tts-0.2.0.vsix`
2. 打开 Cursor，按 `Ctrl+Shift+P` 调出命令面板，输入并选择 `Extensions: Install from VSIX...`，选中刚才的文件
3. 再按 `Ctrl+Shift+P`，执行 `Developer: Reload Window` 让扩展生效
4. 状态栏右侧出现「自动朗读:开」，点一下可以关闭；`Alt+R` 朗读选中或剪贴板文本，`Ctrl+Alt+S` 停止
   （朗读时点状态栏上的「朗读中…」也是停止）

**macOS**

1. 下载同一个 `cursor-auto-tts-0.2.0.vsix`，例如保存到「下载」文件夹
2. 打开 Cursor，按 `⇧⌘P` 调出命令面板，输入并选择 `Extensions: Install from VSIX...`，选中该文件
3. 再按 `⇧⌘P`，执行 `Developer: Reload Window`
4. 快捷键相应换成 macOS 的写法：`⌥R` 朗读，`⌃⌥S` 停止，`⌥]` / `⌥[` 加快 / 减慢语速；
   `Ctrl+Shift+P` 一律是 `⇧⌘P`
5. 配置 hooks 时请用仓库自带的 `run-hook.sh` 启动器，原因见下一节

### 方式二：从源码构建

```bash
git clone https://github.com/flying-spider/cursor-auto-talk.git
cd cursor-auto-talk/cursor-auto-tts
npm install
npm test             # 可选：自测，不发网络请求、不发声
npm run package      # 重新生成 cursor-auto-tts-0.2.0.vsix
```

生成后按方式一安装该 vsix。也可以不打包，直接在 Cursor 里执行
`Developer: Install Extension from Location...` 并选中 `cursor-auto-tts` 目录。

## 配置自动朗读（hooks，零 token）

扩展装好后还只是「能朗读」。要让 AI 每产出一条回复自动念出来，在 `~/.cursor/hooks.json` 里挂一个
`afterAgentResponse` hook：Windows 是 `%USERPROFILE%\.cursor\hooks.json`，macOS 是 `~/.cursor/hooks.json`。

**Windows**

```json
{
  "version": 1,
  "hooks": {
    "afterAgentResponse": [
      {
        "command": "node \"C:\\Users\\你的用户名\\Desktop\\自动朗读\\cursor-auto-tts\\hooks\\after-agent-response.js\"",
        "timeout": 5
      }
    ]
  }
}
```

**macOS**

```json
{
  "version": 1,
  "hooks": {
    "afterAgentResponse": [
      {
        "command": "/bin/sh \"/Users/你的用户名/Desktop/自动朗读/cursor-auto-tts/hooks/run-hook.sh\"",
        "timeout": 5
      }
    ]
  }
}
```

两个要点：

- 上面的路径指向**克隆下来的仓库目录**，这个路径稳定、扩展升级也不会变。如果只用 vsix 安装、没有克隆仓库，
  也可以指向扩展自己的安装目录：Windows 是
  `%USERPROFILE%\.cursor\extensions\local.cursor-auto-tts-0.2.0\hooks\after-agent-response.js`，
  macOS 是 `~/.cursor/extensions/local.cursor-auto-tts-0.2.0/hooks/run-hook.sh`。
- macOS 请用 `run-hook.sh` 而不是直接写 `node`：从 Dock 启动的 Cursor 继承的是极简 PATH
  （通常只有 `/usr/bin:/bin:/usr/sbin:/sbin`），找不到 Homebrew / nvm 安装的 node。
  启动器会依次尝试 PATH、`/opt/homebrew/bin/node`、`/usr/local/bin/node` 和 nvm/volta/fnm 的默认路径。

改完 `hooks.json` 后重启 Cursor（或在 `Customize → Hooks` 面板确认已加载），状态栏保持「自动朗读:开」即可。
听不到声音时，先访问 `http://127.0.0.1:51730/status` 确认扩展在跑，再看 `~/.cursor/cursor-tts-play.log`。

## 工作方式

三种触发源（hooks / DOM 观察器 / MCP 工具）都把文本投递到本机 `127.0.0.1:51730/speak`，
扩展负责：

1. **切段**：按句末标点切成小段（每段最多 `segmentChars` 字，默认 60），第一段合成完立刻出声；
2. **并行合成**：同时合成 `synthesisConcurrency` 段（默认 3）。edge-tts 合成速度约为实时的 4 倍，
   后面的句子在前一句还在播时就已准备好；
3. **逐段播放 + 标点停顿**：一段一段播，每段念完后按它的结尾标点停一下
   （句号/问号/感叹号 = `segmentPauseMs`，默认 200ms；分号 = 0.75 倍；逗号/顿号 = 0.5 倍）。
   以前是把几段拼成一条 mp3 连着播，句子之间没有换气、听起来像一口气冲下去；
4. **立即停止**：点「停止朗读」（命令面板、快捷键、或点状态栏上的「朗读中…」）会马上杀掉播放进程，
   并静音本轮回复剩下的内容 —— 不会出现「按了停止它接着念」「停止之后又被新到的句子重新唤醒」；
   下一轮回复（或手动 `Alt+R`）会自动恢复朗读；
5. **失败回退**：合成连续失败时退回系统语音，不会整条哑掉。

## 同时开了多个 Cursor 窗口

本机只有一个朗读端口（`51730`），只有一个窗口真正在念（先占到端口的那个），其余窗口绑端口失败、只显示状态栏。
为了让每个窗口里的操作都有效：「停止朗读」和 `Alt+R` 手动朗读在**任何窗口**按都会生效 ——
非主窗口会自动把请求转发给正在念的那个窗口；主窗口关掉后，其余窗口会在 20 秒内接手端口。

## 调整语速

状态栏上会显示当前倍速（如「自动朗读:开 1.2×」）。三种改法：

- 快捷键：`Alt+]` 加快 10%，`Alt+[` 减慢 10%（macOS 为 `⌥]` / `⌥[`）；
- 命令面板：「朗读语速：加快 / 减慢 / 选择… / 恢复默认」；
- 设置里的 `cursorAutoTts.rate`：`+20%`、`-10%` 是相对百分比，`1.2`、`120%` 是倍速，效果相同。

语速由 edge-tts 合成时直接应用，不会像播放器变速那样变调。改完之后新合成的句子立即生效。

## 自测

```bash
cd cursor-auto-tts && npm test
```

覆盖队列去重/增量、代码块剥离、并行合成与成批播放、mp3 拼接、观察器切句（不发网络请求、不发声）。

## 许可

MIT，见 [`cursor-auto-tts/LICENSE`](cursor-auto-tts/LICENSE)。
