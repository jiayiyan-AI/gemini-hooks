# gemini-hooks

个人 Antigravity / Gemini CLI（`agy`）插件集合，参考 [claude-hooks](../claude-hooks) 设计，**支持 macOS 与 Windows 跨平台**，仅依赖 Node.js（无需 `jq` 或第三方 npm 包）。

## chime — 完成 / 需决策 / 报错提醒 + 终端 Tab 标题同步 + 任务防休眠

### 1. 三类提醒（默认语音播报，支持切回系统音效）

默认开启语音播报（`GEMINI_CHIME_SAY=1`）；设 `GEMINI_CHIME_SAY=0` 切换为可自定义的系统音效：

| 类型 | 默认语音（`SAY=1`） | macOS 默认音（`SAY=0`） | Windows 默认音（`SAY=0`） | 触发时机 |
|---|---|---|---|---|
| **DONE** | `<窗口名> 完成了` | `Hero.aiff` | `C:\Windows\Media\chimes.wav` | 主会话 `Stop` 且 `fullyIdle=true`、非取消/非报错，延迟 `DONE_DELAY` 秒后无新一轮唤醒 |
| **ASK** | `<窗口名> 需要你决定` | `Ping.aiff` | `Windows Notify System Generic.wav` | `ask_question` 提问，或生成带 `ArtifactMetadata.RequestFeedback=true`（等待点 Proceed 审批）的 Artifact 后的 `Stop` |
| **ERROR** | `<窗口名> 出错了` | `Basso.aiff` | `Windows Critical Stop.wav` | 主会话 `Stop` 且 `terminationReason=ERROR` |

平台实现细节：
- **macOS**：语音用系统 `say`（默认 `Tingting`），音效用 `afplay`，支持沿进程树定位所属 `agy` 的 TTY 并通过 OSC 1 同步终端 Tab 标题（如 `✅ ipab (agy)` / `❓ ipab (agy)` / `⏳ ipab (agy)` / `❌ ipab (agy)`）。
- **Windows**：语音通过隐藏窗口的 PowerShell 调用内置 `System.Speech.Synthesis.SpeechSynthesizer`（`-EncodedCommand` UTF-16LE 传递中文不乱码；若 `GEMINI_CHIME_VOICE` 匹配已安装语音则选中，否则自动回退系统默认中文/系统语音）；音效用 `System.Media.SoundPlayer`（若 WAV 缺失回退系统提示音）。

其他行为说明：
- **用户主动取消（`USER_CANCELED`）**：静音，macOS Tab 图标切为 `⏹`。
- **后台任务 / 子 agent 运行中（`fullyIdle=false`）**：压住 DONE，等后台全部结束后唤醒主会话的最终 `Stop` 再播报。
- **子会话过滤**：优先通过本地 `ConversationService/GetConversation` 检查 `metadata.parentConversationId`；当 hook 进程无 LS 环境变量或服务不可达时，自动回退读取 `transcriptPath` 首条记录（`source="SYSTEM"` / `type="SYSTEM_MESSAGE"` 即判定为 subagent），命中后直接静默、不改 Tab 标题且不申请防休眠。
- **延迟防抖（`DONE_DELAY`）**：`Stop` 后默认等待 3 秒；期间同会话触发 `PreInvocation`（新一轮开始）则取消本次 DONE。
- **平台边界**：Antigravity 当前无 `PermissionRequest` / `Notification` hook 事件，为避免误放行权限，`PreToolUse` 仅匹配 `ask_question`，不会拦截普通工具的权限弹窗。

### 1.5 任务执行防休眠（默认开启，允许正常熄屏锁屏）

当主会话正在执行任务时，自动阻止笔记本进入系统空闲休眠（不影响正常熄屏和锁屏），直到任务需要你决策或执行完成/报错/取消后立即释放：

- **持有时机**：`PreInvocation`（模型开始执行）、`PostToolUse(ask_question)`（回答完问题继续执行），以及 `Stop` 且 `fullyIdle=false`（后台任务或子 agent 仍在运行）期间。
- **释放时机**：`PreToolUse(ask_question)`（等待决策）、带 `RequestFeedback=true` 的 Artifact `Stop`（等待审批）、正常完成 `Stop(fullyIdle=true)`、报错 `ERROR`、用户取消 `USER_CANCELED`。
- **多窗口互不干扰**：每个主会话独立维护自己的防休眠锁（`awake.pid`），由操作系统原生引用计数；某个窗口结束或等待决策不会影响其他正在跑任务的窗口。
- **平台实现**：
  - **macOS**：调用系统自带 `caffeinate -i -w <agyPid>`，绑定所属 `agy` 进程存活，即使终端强制关闭或进程崩溃也会自动退出不残留（注：无外接显示器时合盖触发的硬件级合盖休眠不受 `-i` 控制）。
  - **Windows**：通过隐藏窗口的 PowerShell 调用 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` 保持系统不休眠，释放或超时时自动恢复。
- **开关控制**：默认开启（`GEMINI_CHIME_KEEP_AWAKE=1`），可在 `chime.env` 或环境变量中设为 `0` 关闭；与 `GEMINI_CHIME_OFF=1` 独立，静音时仍可防休眠。

---

### 2. 自定义配置

无需修改插件源码，支持两种方式（**环境变量优先级高于配置文件**）：

1. **推荐（macOS / Windows / CLI / Desktop 通用）**：创建 `~/.gemini/config/chime.env`（Windows 路径：`%USERPROFILE%\.gemini\config\chime.env`）：

```dotenv
# 默认已开启语音播报（设 0 切换为下方系统音效）
GEMINI_CHIME_SAY=1
# macOS 默认 Tingting；Windows 可设为 Huihui 等已安装语音子串，未匹配时自动用系统默认语音
GEMINI_CHIME_VOICE=Tingting

# 切回音效模式（GEMINI_CHIME_SAY=0）时生效
# 支持完整路径或系统音短名（macOS: Hero / Glass；Windows: chimes / tada）
# GEMINI_CHIME_DONE=Hero.aiff
# GEMINI_CHIME_ASK=Ping.aiff
# GEMINI_CHIME_ERROR=Basso.aiff
GEMINI_CHIME_VOLUME=0.6
GEMINI_CHIME_REPEAT=3
```

2. **环境变量**：macOS 在 `~/.zshrc` 里 `export GEMINI_CHIME_*=...`，Windows 在系统环境变量或 PowerShell `$PROFILE` 里设置 `$env:GEMINI_CHIME_* = ...`。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_CHIME_OFF` | `0` | 设为 `1` 关闭语音与提示音（不影响 Tab 标题同步与防休眠） |
| `GEMINI_CHIME_SAY` | `1` | 默认 `1` 语音播报窗口名；设为 `0` 改为播放提示音 |
| `GEMINI_CHIME_VOICE` | `Tingting` | 语音名称（macOS 传给 `say -v`；Windows 按子串匹配已安装语音，未命中则用默认语音） |
| `GEMINI_CHIME_DONE` | macOS `Hero.aiff` / Win `chimes.wav` | 完成音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_ASK` | macOS `Ping.aiff` / Win `Windows Notify System Generic.wav` | 需决策音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_ERROR` | macOS `Basso.aiff` / Win `Windows Critical Stop.wav` | 报错音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_VOLUME` | `0.6` | 音量（`0.0`~`1.0`；macOS `afplay` / Windows `SpeechSynthesizer`） |
| `GEMINI_CHIME_REPEAT` | `3` | 提示音重复次数 |
| `GEMINI_CHIME_GAP` | `0.2` | 提示音重复间隔（秒） |
| `GEMINI_CHIME_ASK_DEDUP` | `10` | 同一阻塞在多少秒内只响一次 |
| `GEMINI_CHIME_DONE_DELAY` | `3` | 完成提示延后秒数，期间触发 `PreInvocation` 则取消 |
| `GEMINI_CHIME_TAB_TITLE` | `1` | macOS 设为 `0` 关闭终端 Tab 标题同步（Windows 自动忽略） |
| `GEMINI_CHIME_KEEP_AWAKE` | `1` | 默认 `1` 执行任务时防系统空闲休眠（允许熄屏锁屏）；设为 `0` 关闭 |
| `GEMINI_CHIME_LOG` | 空 | 指定日志路径，每次播报追加一行便于排查 |
| `GEMINI_CHIME_CONFIG` | `~/.gemini/config/chime.env` | 自定义配置文件路径 |

查看系统可用音效与语音：
- **macOS**：`ls /System/Library/Sounds/`、`say -v '?'`
- **Windows (PowerShell)**：`Get-ChildItem C:\Windows\Media\*.wav`、`(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices().VoiceInfo.Name`

---

### 3. 安装与更新（macOS & Windows 相同）

#### 从 GitHub 直接安装（推荐）

```bash
agy plugin install https://github.com/jiayiyan-AI/gemini-hooks/tree/main/chime
agy plugin list
```

#### 从本地克隆安装

```bash
agy plugin install ~/workspace/gemini-hooks/chime
# Windows PowerShell:
# agy plugin install "$HOME\workspace\gemini-hooks\chime"
```

安装到 `~/.gemini/config/plugins/chime` 后，当前和后续 `agy` 会话即可生效；如需更新，重新执行一次 `agy plugin install ...` 覆盖即可。

---

### 4. 验证与测试

```bash
# 运行跨平台自动化测试（同时覆盖 macOS 与 Windows 路径，无声执行）
node ./chime/tests/run.mjs

# 严格校验插件清单与 hooks.json
agy plugin validate --strict ./chime
```

### 依赖

- **macOS / Windows 均仅需 Node.js**（`node` 在 `PATH` 中，建议 Node 18+），无需 `jq` 或额外安装包。
