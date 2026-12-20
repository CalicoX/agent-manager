# sagy

**macOS 原生顶部状态栏下拉面板（`Sagy.app`）+ 命令行工具（`sagy`）**：
1. **Antigravity (`agy` CLI + Desktop App) 双账号一键互切**
2. **本机所有 AI Coding Agent 用量统计与重置倒计时总览**

零第三方运行时依赖，无需 Raycast 或 SwiftBar，直接双击运行独立 `.app` 即可常驻 macOS 顶部状态栏（不占 Dock 图标）。

---

## 状态栏下拉面板功能（`dist/Sagy.app`）

点击顶部状态栏 `⚡ <当前账号>` 下拉弹出原生 SwiftUI 面板：

- **全 Agent 多账号（N Profile）切换**：
  - 为所有 Agent 内置凭证适配器，每个 Agent 可保存任意多个账号
  - 面板内每个 Agent 卡片显示账号 chips，点击切换，支持「切换下一号」、编辑备注、删除
  - 同步 Antigravity CLI + Desktop，切换自动回写刷新后的 Token 并备份回滚点
  - 支持手动登录后「保存当前账号」；部分 Agent 支持自动 logout/login
- **本机 AI Agent 用量与重置倒计时**：
  - 自动扫描本机已安装的 15 款 Agent（Antigravity、Claude Code、OpenAI Codex、Gemini CLI、OpenCode、Cursor、Windsurf、GitHub Copilot、Kiro、Trae、Zed、Aider、Amp、Cline、Roo Code）
  - 彩色配额进度条（绿 / 橙 / 红）+ 重置倒计时（`↻ 2h 15m`）+ 来源标签（`实测` / `推算` / `周期`）
  - 展示每款 Agent 的 `5h` / `今日` / `7d` Token 或对话轮次统计，支持切换「仅看已安装 / 查看全部」
- **设置界面**：点击标题栏齿轮进入，包含「通用偏好」（开机自启、通知开关、自动刷新间隔、隐藏 Agent）与「账号管理」（按 Agent 管理全部 Profile）。
- **开机自启**：面板左下角或设置页勾选「开机自启」即可自动写入 `~/Library/LaunchAgents/com.sagy.menubar.plist`。

---

## 快速上手

### 1. 构建并启动状态栏 App

```bash
cd /Users/stillpilot/Documents/Development/sagy

# 编译打包独立的 Sagy.app（内嵌 sagy 核心，可拖到 /Applications 使用）
npm run build:app

# 启动状态栏下拉应用
open dist/Sagy.app

# 如需长期安装到应用程序目录：
cp -R dist/Sagy.app /Applications/
```

### 2. 链接 CLI（用于首次录入第 2 个账号 & 终端排查）

```bash
npm link
sagy doctor
```

### 3. 录入你的 2 个 Antigravity 账号

```bash
# 1) 保存当前已登录的账号 A（也可以直接在状态栏面板底部点「+ 保存当前号」）
sagy save personal --email "a@gmail.com" --note "Pro"

# 2) 自动退出 Desktop -> agy logout -> agy login 登录账号 B -> 保存快照
sagy add work --email "b@company.com" --note "Team"
```

录入完成后，以后只需点顶部状态栏 `⚡ personal` → 点一下下拉面板里的切换按钮，即可同时切 `agy` CLI 和 Antigravity Desktop App。

---

## 常用 CLI 命令

```bash
sagy                  # 在 2 个账号间一键互切
sagy switch work      # 切换到指定账号（sagy switch - 切回上一个）
sagy status           # 查看当前生效账号与 Desktop 运行状态
sagy usage            # 终端查看本机所有已安装 Agent 的用量与重置倒计时
sagy usage --all      # 同时显示未安装的 Agent
sagy rollback         # 回滚到上一次切换前的凭证
sagy init             # 生成 ~/.config/sagy/config.json 自定义配置
sagy doctor           # 环境与 Keychain 槽位自检
sagy save work --agent codex        # 为任意 Agent 保存当前登录为 profile
sagy switch work --agent codex      # 切换指定 Agent 的账号
sagy toggle --agent opencode        # 指定 Agent 一键切下一个账号
sagy edit work --agent codex --note Team   # 编辑账号备注（不触碰凭证）
sagy config get --json              # 查看配置
sagy config set notifications false # 修改配置（notifications / refresh-interval / hidden-agents）
```

---

## 可选：为 Claude Code 开启官方精确 `5h / 7d` 百分比显示

在 `~/.claude/settings.json` 中添加（复用 Claude Code 官方 `statusLine` 数据，无任何网络请求）：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /Users/stillpilot/Documents/Development/sagy/integrations/claude-statusline/sagy-claude-hook.mjs"
  }
}
```

配置后，状态栏下拉面板里的 **Claude Code** 卡片会自动显示官方精确 `5h` / `7d` 进度条与 `resets_at` 倒计时。
