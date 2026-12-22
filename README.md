# Agent Manager

**macOS 原生顶部状态栏下拉面板（`Agent Manager.app`）+ 命令行工具（`agent-manager` / `amgr`）**：
1. **全 AI Coding Agent 多账号一键切换**（深度支持 Antigravity `agy` CLI + Desktop App 同步切换）
2. **本机所有 AI Agent 剩余额度监控、低额度预警、等效费用估算与 7 日用量趋势**

零第三方运行时依赖，无需 Raycast 或 SwiftBar，原生 SwiftUI + AppKit 无边框毛玻璃面板常驻 macOS 顶部状态栏（纯图标，不占 Dock）。

> 原项目名：`sagy`。启动新版后会自动兼容迁移 `~/.config/sagy`、`sagy.profile.*` Keychain 快照与开机自启 plist，不丢失已有账号数据。

---

## 核心功能

### 1. 原生状态栏下拉面板（`Agent Manager.app`）
点击顶部状态栏闪电图标（低额度预警时自动变为带感叹号图标）弹出面板：
- **全 Agent 多账号（N Profile）切换**：
  - 为全部已扫描 Agent 内置凭证适配器，每个 Agent 可保存任意多个账号
  - 账号与配额合一卡片（2 列紧凑矩阵），点击账号子卡片即切，右键编辑备注或删除（含二次确认）
  - 切换自动回写刷新后的 Token 并备份回滚点，`···` 菜单与设置页均提供 **「回滚」** 入口
  - 新增账号弹窗按 Agent 能力自适应：支持自动登录的 Agent 提供「打开终端登录」，其余展示参考命令并引导保存当前登录
- **本机 AI Agent 剩余额度与趋势监控**：
  - 自动扫描真实已安装的 CLI / `.app` / IDE 扩展（绝不因残留配置目录误报）
  - 统一展示**剩余额度（`剩余 XX%`）**：`>40%` 绿、`16%~40%` 橙、`≤15%` 红，附重置倒计时（`↻ 2h 15m`）
  - **多账号分账号配额缓存**：Antigravity、Claude Code、Codex 等按账号别名分别缓存配额窗口（`<agentId>-accounts.json`）
  - **低额度预警、恢复提醒与临时静音（Snooze）**：剩余额度低于阈值（默认 `15%`，可配置）时发送系统通知并在面板顶部提示可一键切换的更充裕账号；支持静音 1h / 4h / 24h 或一键恢复
  - **等效 API 费用估算与 7d / 30d 用量趋势**：3 列 KPI 槽展示 `5h` / `今日` / `7d` Token 用量与 `≈$X.XX` 估算成本，趋势图支持点击在 `7d` 与 `30d` 之间切换，账号行展示数据更新时间（如 `3m 前`）
  - **状态栏右键快捷菜单 & 智能切换**：右键顶部图标可快速切换任意多账号 Agent 的账号（`★` 标注当前最充裕账号）、立即刷新、静音提醒或直达设置
- **个性化与集成**：
  - **无描边毛玻璃视觉 & 快速 `easeInOut` 渐显动画**：点击卡片标题整行即可展开/折叠，设置页支持**拖拽排序**（含右键置顶/上移/下移兜底）与显示/隐藏
  - **自定义全局快捷键录制**（Carbon `RegisterEventHotKey`，无需辅助功能权限）：设置页支持录制任意 `⌃/⌥/⇧/⌘` 组合键与冲突提示（默认 `⌃ ⌥ S` 唤起/隐藏面板、`⌃ ⌥ A` 切换 Antigravity 下一号）
  - **Claude Code Hook 一键开关**：设置页一键启用/关闭 `statusLine` 钩子（自动安全合并并备份 `~/.claude/settings.json`）
  - **应用内检查更新 & 开机自启**：设置页可一键检查 GitHub Releases 最新版本，勾选即可维护 `~/Library/LaunchAgents/com.agentmanager.menubar.plist`

### 2. 命令行工具（`agent-manager` / `amgr`）

```bash
# 环境要求：Node.js >= 22.18（零第三方运行时依赖）
git clone https://github.com/CalicoX/agent-manager.git
cd agent-manager

# 编译打包独立的 Agent Manager.app（内嵌核心、Hook 脚本与 AppIcon.icns）
npm run build:app

# 替换安装到 /Applications/Agent Manager.app 并启动
bash scripts/replace-app.sh

# 可选：链接全局 CLI 命令（agent-manager 与 amgr）
npm link
amgr doctor
```

#### 常用命令

```bash
amgr                                    # 在已保存账号间一键互切（默认 Antigravity）
amgr switch work                        # 切换到指定账号（- 切回上一个，best 智能切到最充裕账号）
amgr save personal --email "a@mail.com" # 保存当前已登录账号快照到 Keychain
amgr add work --email "b@company.com"   # 自动退出 -> 注销 -> 登录新账号并保存
amgr edit work --note Team              # 编辑账号备注（不触碰凭证）
amgr status [--agent codex]             # 查看当前生效账号与状态
amgr rollback [--agent codex]           # 回滚到上一次切换前的凭证
amgr usage [--all] [--json] [--export csv|json]
                                        # 查看或导出本机所有已安装 Agent 用量、费用估算与剩余额度
amgr alerts snooze <分钟|off>           # 临时静音低额度预警通知（如 60、240、off）
amgr hook claude status|enable|disable  # 一键管理 Claude Code 官方配额 statusLine 钩子
amgr config get [--json]                # 查看当前配置
amgr config set <key> <value>           # 修改配置：
                                        #   notifications / quota-alerts / low-quota-alert / alert-snooze /
                                        #   refresh-interval / hidden-agents / agent-order /
                                        #   collapsed-agents / hotkey-toggle / hotkey-switch
amgr init                               # 生成 ~/.config/agent-manager/config.json 默认配置
amgr doctor                             # 环境与 Keychain 槽位自检
```

---

## 目录结构

- `src/`：TypeScript 核心（Node >= 22.18 原生执行，零第三方依赖），各 Agent 扫描器拆分为 `src/agents/scanners/*`
- `integrations/menubar/Sources/`：原生 macOS 状态栏应用模块化源码（SwiftUI + AppKit + Carbon）
- `integrations/menubar/AppIcon.icns`：macOS 应用图标
- `integrations/claude-statusline/sagy-claude-hook.mjs`：Claude Code 官方配额采集 Hook
- `packaging/homebrew/agent-manager.rb`：Homebrew Cask 模板
- `scripts/`：`build-app.sh`（支持 `ARCH=universal`）、`replace-app.sh`、`install-and-restart.sh`
- `tests/`：`node --test` 单元测试

---

## 开发与验证

```bash
npm test                     # 运行全部单元测试
npm run build:app            # 编译打包当前架构 dist/Agent Manager.app
ARCH=universal npm run build:app  # 构建 arm64 + x86_64 通用二进制
npm run deploy:app           # 一键构建、替换 /Applications/Agent Manager.app 并重启
```

版本号单一数据源为 `package.json`（`build-app.sh` 与 `replace-app.sh` 自动读取）。GitHub Actions 在 macOS runner 上自动运行 `npm test` 与 `npm run build:app`；推送 `v*` 标签会自动打包并发布 Universal `Agent-Manager-vX.Y.Z-macos.zip` 到 GitHub Releases。

> 首次打开 GitHub Releases 下载的 ad-hoc 签名应用时，如遇 macOS Gatekeeper 提示，可执行：`xattr -dr com.apple.quarantine "/Applications/Agent Manager.app"`。

---

## License

[MIT](./LICENSE)
