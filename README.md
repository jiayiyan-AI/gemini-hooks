# gemini-hooks

个人 Antigravity / Gemini CLI（`agy`）插件集合，参考 [claude-hooks](../claude-hooks) 设计，适用于 macOS。

## chime — 完成 / 需决策 / 报错提示音 + 终端 Tab 标题同步

### 1. 三类提醒（默认语音播报，支持切回系统音效）

默认开启语音播报（`GEMINI_CHIME_SAY=1`，使用 `say -v Tingting`）；设 `GEMINI_CHIME_SAY=0`（或本机无 `say` 时）切换为可自定义的 macOS 系统音效：

| 类型 | 默认语音（`SAY=1`） | 系统音（`SAY=0` 时默认） | 触发时机 |
|---|---|---|---|
| **DONE** | `<窗口名> 完成了` | `Hero.aiff` | 主会话 `Stop` 且 `fullyIdle=true`、非取消/非报错，延迟 `DONE_DELAY` 秒后无新一轮唤醒 |
| **ASK** | `<窗口名> 需要你决定` | `Ping.aiff` | `ask_question` 提问，或生成带 `ArtifactMetadata.RequestFeedback=true`（等待点 Proceed 审批）的 Artifact 后的 `Stop` |
| **ERROR** | `<窗口名> 出错了` | `Basso.aiff` | 主会话 `Stop` 且 `terminationReason=ERROR` |

其他行为说明：
- **用户主动取消（`USER_CANCELED`）**：静音，Tab 图标切为 `⏹`。
- **后台任务 / 子 agent 运行中（`fullyIdle=false`）**：压住 DONE，等后台全部结束后唤醒主会话的最终 `Stop` 再播报。
- **子会话过滤**：若可通过本地 `ConversationService/GetConversation` 获取会话元数据且 `metadata.parentConversationId` 非空，直接静默且不改 Tab 标题。
- **延迟防抖（`DONE_DELAY`）**：`Stop` 后默认等待 3 秒；期间同会话触发 `PreInvocation`（新一轮开始）则取消本次 DONE。
- **平台边界**：Antigravity 当前无 `PermissionRequest` / `Notification` hook 事件，为避免误放行权限，`PreToolUse` 仅匹配 `ask_question`，不会拦截普通工具的权限弹窗。

---

### 2. 解决多个 `agy` Tab 无法区分的问题

默认开启 `GEMINI_CHIME_TAB_TITLE=1`：脚本会沿进程树找到所属 `agy` 进程对应的终端 TTY，通过 OSC 1（`\033]1;...\007`）实时更新**当前这个 Tab** 的标题（支持 iTerm2、Terminal.app、Ghostty、WezTerm、Kitty 等）：

- 思考 / 执行中：`⏳ ipab · Project Startup Guide`
- 需要你决定：`❓ ipab · Project Startup Guide`
- 已完成：`✅ ipab · Project Startup Guide`
- 出错：`❌ ipab · Project Startup Guide`
- 已取消：`⏹ ipab · Project Startup Guide`

标题优先级：Antigravity 会话标题（`annotations.title`，配合项目目录名避免重名）→ 项目目录名（`cwd`）→ `Gemini`。

> **iTerm2 提示**：需确保 `Settings → Profiles → Terminal → Terminal may set tab/window title` 为勾选状态（默认开启）。

---

### 3. 自定义配置

无需修改插件源码，支持两种方式（**环境变量优先级高于配置文件**）：

1. **推荐（CLI / Desktop / IDE 通用）**：创建 `~/.gemini/config/chime.env`：

```dotenv
# 默认已开启语音播报（设 0 切换为下方系统音效）
GEMINI_CHIME_SAY=1
GEMINI_CHIME_VOICE=Tingting
# 切回音效模式（GEMINI_CHIME_SAY=0）时生效，支持完整路径或系统音短名
GEMINI_CHIME_DONE=Hero.aiff
GEMINI_CHIME_ASK=Ping.aiff
GEMINI_CHIME_ERROR=Basso.aiff
GEMINI_CHIME_VOLUME=0.6
GEMINI_CHIME_REPEAT=2
```

2. **环境变量**：在 `~/.zshrc` 里 `export GEMINI_CHIME_*=...`。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_CHIME_OFF` | `0` | 设为 `1` 关闭提示音（不影响 Tab 标题同步） |
| `GEMINI_CHIME_DONE` | `/System/Library/Sounds/Hero.aiff` | 完成音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_ASK` | `/System/Library/Sounds/Ping.aiff` | 需决策音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_ERROR` | `/System/Library/Sounds/Basso.aiff` | 报错音（留空 `""` 可单独静音） |
| `GEMINI_CHIME_VOLUME` | `0.6` | `afplay` 音量 |
| `GEMINI_CHIME_REPEAT` | `3` | 重复次数 |
| `GEMINI_CHIME_GAP` | `0.2` | 重复间隔（秒） |
| `GEMINI_CHIME_ASK_DEDUP` | `10` | 同一阻塞在多少秒内只响一次 |
| `GEMINI_CHIME_DONE_DELAY` | `3` | 完成提示延后秒数，期间触发 `PreInvocation` 则取消 |
| `GEMINI_CHIME_SAY` | `1` | 默认 `1` 使用 `say` 朗读窗口名；设为 `0` 改为播放 `afplay` 提示音（无 `say` 时自动回退提示音） |
| `GEMINI_CHIME_VOICE` | `Tingting` | `say` 语音（`say -v '?'` 查看可选） |
| `GEMINI_CHIME_TAB_TITLE` | `1` | 设为 `0` 关闭终端 Tab 标题同步 |
| `GEMINI_CHIME_LOG` | 空 | 指定日志路径，每次播报追加一行便于排查 |
| `GEMINI_CHIME_CONFIG` | `~/.gemini/config/chime.env` | 自定义配置文件路径 |

查看系统自带音效：`ls /System/Library/Sounds/`。

---

### 4. 安装与启用

#### 方式一：通过 `agy plugin install` 安装（推荐）

```bash
agy plugin install ~/workspace/gemini-hooks/chime
# 查看已安装插件与 hook 状态：
agy plugin list
```

该方式会把插件安装到 `~/.gemini/config/plugins/chime`，可在 `/plugin` 面板或 `agy plugin enable/disable chime` 中直接开关；修改本地源码后重新执行一次 `agy plugin install` 即可覆盖更新。

#### 方式二：通过 `plugins.json` 本地零拷贝挂载（开发调试用）

如果希望改完源码无需重新 `install` 即刻生效，**不要同时使用方式一**（避免重复注册触发两次），仅在 `~/.gemini/config/plugins.json` 中配置：

```json
{
  "entries": [
    {
      "path": "~/workspace/gemini-hooks",
      "include_only": ["chime"]
    }
  ]
}
```

#### 同步到其他电脑

推送到 GitHub 后，在其他电脑上直接执行：

```bash
agy plugin install https://github.com/jiayiyan-AI/gemini-hooks/tree/main/chime
```

安装完成后，新开的 `agy` 会话会自动加载该插件。

---

### 5. 验证与测试

```bash
# 运行自动化测试（stub afplay/say/curl，无声执行）
./chime/tests/run.sh

# 严格校验插件清单与 hooks.json
agy plugin validate --strict ./chime
```

### 依赖

macOS 专用：依赖系统自带 `afplay`（及可选 `say`）与 `jq`（`brew install jq`）。缺少 `jq` 或 `afplay` 时 hook 仍会返回合法 JSON 并静默退出，不影响正常对话。
