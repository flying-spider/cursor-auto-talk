# Cursor Auto TTS 朗读

让 Cursor 里 AI 的回复自动朗读出来。音色来自微软 Edge 神经网络语音（免费、无需 Key、不依赖 Cursor 后端），
断网或合成失败时回退到系统语音。Windows / macOS 都可用（Linux 尽力支持）。

最重要的一点：**朗读不消耗模型 token**。触发源完全在模型之外，内容不进入对话上下文。

## 三种触发方式

| 方式 | 触发时机 | 是否要手动操作 | token 成本 | 平台 |
| --- | --- | --- | --- | --- |
| **hooks（推荐）** | Agent 每完成**一条消息** | 不需要，配一次长期有效 | 0 | Win / mac |
| DOM 观察器（可选增强） | 正文**每出一句** | 每次重启 Cursor 要粘贴脚本 | 0 | Win / mac |
| MCP `speak` 工具 | 模型自己调用 | 不需要 | **有成本**，会重复一遍回复 | Win / mac |

三者都往本机 `127.0.0.1:51730/speak` 投递文本，扩展负责合成与播放。
DOM 观察器和 hooks 可以同时开，扩展侧有去重逻辑，同一段内容不会被念两遍。

> 想彻底零成本，就把「每轮回复前调用 speak 工具」那条规则删掉，只留 hooks。
> 那条规则会让模型把回复内容再生成一遍作为工具入参，等于每条回复多花一份输出 token，
> 并且会永久留在上下文里被反复重发。

## 安装扩展

### 方式 A：安装打包好的 VSIX（推荐）

仓库里已经带了 `cursor-auto-tts-0.2.0.vsix`，下载后直接安装，不需要 Node.js 环境：

1. 下载 <https://github.com/flying-spider/cursor-auto-talk/raw/main/cursor-auto-tts/cursor-auto-tts-0.2.0.vsix>
2. 打开命令面板（Windows `Ctrl+Shift+P`／macOS `⇧⌘P`）→ `Extensions: Install from VSIX...` → 选择该文件
3. 再次打开命令面板 → `Developer: Reload Window` 让扩展生效

想自己重新打包：在本目录执行 `npm install && npm run package`，生成的 `cursor-auto-tts-0.2.0.vsix` 就在本目录。

### 方式 B：从源码加载

1. 本目录执行 `npm install`
2. 命令面板（Windows `Ctrl+Shift+P`／macOS `⇧⌘P`）→ `Developer: Install Extension from Location...` → 选择本目录

装好后状态栏右侧会多出一个「自动朗读」按钮，点它可以开关。快捷键：

- Windows：`Alt+R` 朗读选中或剪贴板文本，`Ctrl+Alt+S` 停止
- macOS：`⌥R` 朗读，`⌃⌥S` 停止

## 配置 hooks（零 token 自动朗读）

1. 在 `~/.cursor/hooks.json` 写入（macOS 路径换成你的实际路径）：

```json
{
  "version": 1,
  "hooks": {
    "afterAgentResponse": [
      {
        "command": "node \"C:\\Users\\flyingpig\\Desktop\\自动朗读\\cursor-auto-tts\\hooks\\after-agent-response.js\"",
        "timeout": 5
      }
    ]
  }
}
```

macOS 上不要直接写 `node`——从 Dock 启动的 Cursor 继承的是极简 PATH
（通常只有 `/usr/bin:/bin:/usr/sbin:/sbin`），Homebrew 或 nvm 装的 node 找不到。
用仓库自带的启动器，它会自己去找 node：

```json
"command": "/bin/sh \"/Users/你的用户名/Desktop/自动朗读/cursor-auto-tts/hooks/run-hook.sh\""
```

也可以参考 `hooks.json.macos.example`。启动器会依次尝试 PATH、
`/opt/homebrew/bin/node`、`/usr/local/bin/node`、nvm/volta/fnm 的默认路径；
如果你的 node 在别处，直接把绝对路径写进 `run-hook.sh`。

2. 重启 Cursor（或等它自动重载 hooks），状态栏点成「自动朗读:开」。

就这样。AI 每产出一条消息就会念一条，长任务中途的中间回复也会念，不用等整个任务跑完。

**为什么不用注册 `afterAgentThought`**：思考过程由那个 hook 投递，不注册它就永远不会被朗读。
代码块和 markdown 符号在扩展的 `cleanForSpeech` 里剥掉（可用 `cursorAutoTts.skipCodeBlocks` 关闭）。

### 分段合成 + 逐段播放 + 标点停顿

整条回复不会被一次性合成，也不会一段一段地「合成一段、播一段、等下一段」。现在的做法是：

- **切段**：按句末标点切成小段（每段最多 `segmentChars` 字，默认 60），第一段合成完就立刻出声。
- **并行合成**：同时在合成 `synthesisConcurrency` 段（默认 3）。edge-tts 的合成速度约是实时的 4 倍，
  3 路并行下来，后面的句子永远在你听前一句的时候就准备好了，不必停下来等合成。
- **逐段播放**：一段念完再取下一段，不再把很多段拼成一条长音频。停止只需打断当前这一小段，
  而且不会出现「新的一批文本一到就无缝续上」的连读。
- **标点停顿**：每段念完后按它的结尾标点停一下 —— 句号/问号/感叹号 = `segmentPauseMs`（默认 200ms），
  分号 = 0.75 倍，逗号/顿号 = 0.5 倍，没有标点收尾的碎片 = 0.4 倍。
  逗号以内更细的停顿由 TTS 自己处理，这里补的是「段与段之间」的那一口气。
  觉得太赶就把 `segmentPauseMs` 调到 300，觉得太拖就调到 120，设 0 关闭全部停顿。
- **常驻播放进程**：Windows 上第一次朗读时会起一个后台 PowerShell 常驻进程，MCI 只初始化一次，
  免得每段都新开一个 PowerShell（冷启动 1.2 秒以上）。
- **立即停止**：见下面的「停止朗读」。

### 停止朗读

「停止朗读」做三件事：清空队列、杀掉正在播放的进程（macOS 直接结束 `afplay`，Windows 结束常驻 MCI 播放）、
并进入「本轮静音」。第三件事是以前最容易被忽略的：hooks 和 DOM 观察器在停止之后还会继续投递
同一轮回复剩下的文本，只要还照常入队，就立刻被重新念出来 —— 用户看到的就是「按了停止它还在念」。

静音只针对**同一轮回复**（hook 的 `generation_id`、观察器给每个消息节点的编号）。下一轮回复、
手动 `Alt+R`、或重新打开自动朗读，都会自动恢复。没有轮次标识的老投递方（只发 `text` + `stream`）
会退化成「安静 3 秒之后恢复」。

另外播放层以前只记一个子进程句柄，停止和播放擦肩而过（前一个刚退、新的还没起来）时就找不到可杀的目标；
现在记的是一个集合，并且每次停止都会递增一个代号，停止之后才轮到的那一段会自己放弃出声。

`GET /status` 返回 `muted`，`POST /stop` 也能触发停止（给外部脚本留的入口）。

### 同时开了很多 Cursor 窗口

本机只有一个朗读端口（`51730`），所以**只有一个窗口真正在念**（先占到端口的那个，称作「朗读主窗口」），
其余窗口的扩展只是显示状态栏、绑端口失败。为了避免「在别的窗口点停止没反应」：

- 「停止朗读」在任何窗口按都会生效 —— 非主窗口会把它转发给主窗口；
- `Alt+R` 手动朗读在任何窗口按都会生效 —— 同样的转发，声音只在主窗口出，不会两个窗口一起响；
- 主窗口关掉之后，其余窗口会在 20 秒内尝试接手端口，自动朗读不会因此彻底哑掉。

### 调整语速

状态栏会显示当前倍速（「自动朗读:开 1.2×」）。三种改法：

- `Alt+]` 加快 10%，`Alt+[` 减慢 10%（macOS `⌥]` / `⌥[`）；
- 命令面板：「朗读语速：加快 / 减慢 / 选择… / 恢复默认」；
- 设置 `cursorAutoTts.rate`：`+20%`、`-10%` 是相对百分比，`1.2`、`120%` 是倍速，效果相同。

语速在合成时就应用（SSML 的 `prosody rate`），不会像播放器变速那样变调。

### 验证 hooks 是否生效

- 日志：`~/.cursor/cursor-tts-hook.log`，每次触发会记一行 `speak chars=... enc#N`
- **实际朗读文本**：`~/.cursor/cursor-tts-spoken.log`，记录每一段真正送去合成的话，带来源标签
  （`[hook/stream]` hooks 或观察器、`[mcp]` MCP 工具、`[manual]` 手动）。想确认「念的和界面是否一致」就看这个文件。
- 解析异常：`~/.cursor/cursor-tts-hook-raw.log` 会保存原始 payload，用来定位编码/截断问题。
- 状态探测：浏览器或 PowerShell 访问 `http://127.0.0.1:51730/status`，应返回 `{"ok":true,"autoRead":true,...}`
- 想确认「工具调用之间的中间消息是否也触发」，把 `afterAgentResponse` 临时换成
  `hooks/debug-log.js`，跑一个长任务后看 `~/.cursor/cursor-tts-hook-debug.log` 有几条记录。

> Windows 上 Cursor 用 PowerShell 把 hook 的 JSON 管道喂进来，而 PowerShell 对原生进程的默认编码
> 是本地代码页（中文系统即 GBK），不是 UTF-8。GBK 的尾字节可能恰好是 `\`，按 UTF-8 解码会让 JSON
> 变成非法转义。hook 脚本因此会依次尝试 UTF-8 / UTF-16 / GBK 解码，取「能解析且没有替换字符」的那个。

## 可选：句级流式（DOM 观察器）

hooks 的粒度是「一条消息写完」。想要边出字边念，再叠加 DOM 观察器：

1. `Ctrl+Shift+P` → `Toggle Developer Tools`（**主窗口**的，不是扩展开发窗口）
2. Console 标签粘贴 `inject/observer.js` 全文，回车
3. 状态栏保持「自动朗读:开」

观察器的行为：按消息节点记已读偏移，凑够一句（`。！？；`）就投递；停顿 450ms 把半句也投递；
注入时把已有的历史全部标记为已读，不会把旧对话重念一遍。

**代价**：每次重启 Cursor 要重新粘贴一次；Cursor 升级若改动 DOM 结构，需要维护
`SELECTORS` / `STRIP_SELECTOR`。所以推荐以 hooks 为主，观察器按需开。

## 设置

`Ctrl+,` 搜索 `cursorAutoTts`：

- `voice`：音色，默认 `zh-CN-XiaoxiaoNeural`（晓晓）。可用 `npx edge-tts --list-voices` 查看全部。
- `rate`：语速，如 `+10%` / `-10%`（相对百分比），或 `1.2` / `120%`（倍速）。快捷键 `Alt+]` / `Alt+[` 改的就是它。
- `segmentPauseMs`：段与段之间的停顿（默认 200ms，按标点缩放）。设 0 关闭停顿。
- `skipCodeBlocks`：是否跳过代码块（默认开）。
- `codeBlockHint`：代码块替换成的朗读文本，设成空字符串就完全不出声。
- `segmentChars`：分段合成的最大字数（默认 60）。调小首段更快出声，但往返次数变多。
- `synthesisConcurrency`：并行合成的段数（默认 3，可设 1~8）。多段回复里靠它保证后面的句子提前合成好；
  设成 1 就退回「边合成边播」，网络慢时更容易出现段间空档。
- `fallbackToSystem`：edge-tts 连续两次失败时是否回退系统语音（默认开）。系统语音缺少抑扬顿挫，
  不想要就关掉，失败时静默跳过。
- `autoRead`：自动朗读总开关（默认开）。
- `minChunkChars`：流式分片的最小长度，太短的分片丢弃。
- `dedupe`：hooks 与观察器同时投递时只念没念过的部分（默认开）。

快捷键：`Alt+R` 朗读选中/剪贴板，`Ctrl+Alt+S` 停止，`Alt+]` / `Alt+[` 加快 / 减慢语速。
朗读过程中点状态栏上的「朗读中…」也是停止。

## 跨平台说明

- **合成**：`msedge-tts` 是纯 Node 实现，Windows / macOS 行为一致。合成器会复用同一个
  WebSocket 连接并在失败时自动重连重试，所以正常情况不会掉到系统语音（这是「音色变难听」的常见原因）。
- **播放**：Windows 用常驻 PowerShell 进程 + `winmm.dll` 的 MCI 接口（无窗口、无 message pump），
  进程起不来或卡住时自动回退到「每次新开一个 powershell」；macOS 用系统自带的 `afplay`；
  Linux 依次尝试 `ffplay` / `mpg123`。
- **系统语音回退**：Windows SAPI / macOS `say` / Linux `espeak-ng`、`spd-say`。
- **hook 命令**：Windows 上 Cursor 用 PowerShell 执行 hook 并把 JSON 管道喂进来，
  macOS 是普通进程 stdin。脚本用 `node` 写，两端都能直接工作。

## 常见问题

- **没有声音**：确认系统音量；访问 `http://127.0.0.1:51730/status` 看扩展是否在跑；
  看 `~/.cursor/cursor-tts-play.log`。
- **hook 不触发**：确认 `~/.cursor/hooks.json` 路径正确、`node` 在 PATH 里；
  Cursor 的 `Customize → Hooks` 面板能看到已加载的 hooks 和错误。
- **念了两遍**：同时开了 MCP `speak` 规则和 hooks。删掉那条规则即可（去重只兜底明显重复）。
- **念的内容和界面不一样**：先看 `~/.cursor/cursor-tts-spoken.log` 的来源标签。
  `[mcp]` 说明是模型自己调 speak 工具写的复述，不是原文——删掉那条规则即可；
  `[hook/stream]` 则是原文经过清洗（代码块、markdown 符号、链接），属于预期差异，
  可用 `cursorAutoTts.codeBlockHint` 调整代码块提示语。
- **想换音色**：`voice` 可设为 `zh-CN-XiaoyiNeural`、`zh-CN-YunxiNeural`、`en-US-AriaNeural` 等。

## 自测

```bash
npm test
```

覆盖队列去重/增量、代码块剥离、并行合成与逐段播放＋标点停顿、停止后静音与恢复
（`test/pipeline.test.js`）、停止时杀掉播放进程（`test/player.test.js`）、
mp3 拼接、观察器切句与半句收尾（不发网络请求、不发声）。
