# sagy

**macOS 原生顶部状态栏下拉面板（`Sagy.app`）+ 命令行工具（`sagy`）**：
1. **全 AI Coding Agent 多账号一键切换**（深度支持 Antigravity `agy` CLI + Desktop App 同步切换）
2. **本机所有 AI Agent 剩余额度监控、低额度预警、等效费用估算与 7 日用量趋势**

零第三方运行时依赖，无需 Raycast 或 SwiftBar，原生 SwiftUI + AppKit 无边框毛玻璃面板常驻 macOS 顶部状态栏（纯图标，不占 Dock）。

---

## 核心功能

### 1. 原生状态栏下拉面板（`Sagy.app`）
点击顶部状态栏闪电图标（低额度预警时自动变为带感叹号图标）弹出面板：
- **全 Agent 多账号（N Profile）切换**：
  - 为全部已扫描 Agent 内置凭证适配器，每个 Agent 可保存任意多个账号
  - 面板卡片显示账号 chips，点击即切，右键编辑备注或删除（含二次确认）
  - 切换自动回写刷新后的 Token 并备份回滚点，卡片与设置页均提供 **「回滚」** 按钮
  - 新增账号弹窗按 Agent 能力自适应：支持自动登录的 Agent 提供「打开终端执行登录命令」，其余直接展示参考命令并引导保存当前登录
- **本机 AI Agent 剩余额度与趋势监控**：
  - 自动扫描真实已安装的 CLI / `.app` / IDE 扩展（绝不因残留配置目录误报）
  - 统一展示**剩余额度（`剩余 XX%`）**：`>40%` 绿、`16%~40%` 橙、`≤15%` 红，附重置倒计时（`↻ 2h 15m`）与来源标签（`实测` / `推算` / `周期`）
  - **多账号分账号配额缓存**：Antigravity、Claude Code、Codex 等按账号别名分别缓存配额窗口（`<agentId>-accounts.json`）
  - **低额度预警 & 恢复提醒**：剩余额度低于阈值（默认 `15%`，可配置）时发送系统通知并在面板顶部提示；若同 Agent 其他账号额度更充裕，提供一键切换建议按钮
  - **等效 API 费用估算与 7 日迷你柱状图**：展示 `5h` / `今日` / `7d` Token 用量、`≈$X.XX` 估算成本与近 7 日活动趋势
- **个性化与集成**：
  - **卡片折叠与自定义排序**：点击卡片标题左侧箭头折叠/展开，设置页支持上移 / 下移 / 置顶与隐藏 Agent
  - **全局快捷键**（基于 Carbon `RegisterEventHotKey`，无需辅助功能权限）：默认 `⌃⌥S` 唤起/隐藏面板、`⌃⌥A` 切换 Antigravity 下一号，可在设置页修改或关闭
  - **Claude Code Hook 一键开关**：设置页一键启用/关闭 `statusLine` 钩子（自动将脚本托管至 `~/.config/sagy/hooks/` 并安全合并 `~/.claude/settings.json`，保留已有配置并自动备份）
  - **开机自启**：面板底部或设置页勾选即可自动维护 `~/Library/LaunchAgents/com.sagy.menubar.plist`

### 2. 命令行工具（`sagy`）

```bash
# 安装依赖：Node.js >= 22.18（零第三方运行时依赖）
git clone https://github.com/CalicoX/sagy.git
cd sagy

# 编译打包独立的 Sagy.app（内嵌 sagy 核心与 Hook 脚本）
npm run build:app

# 替换安装到 /Applications/Sagy.app 并启动
bash scripts/replace-app.sh

# 可选：链接全局 CLI 命令
npm link
sagy doctor
```

#### 常用命令

```bash
sagy                                    # 在已保存账号间一键互切（默认 Antigravity）
sagy switch work                        # 切换到指定账号（- 表示切回上一个）
sagy save personal --email "a@mail.com" # 保存当前已登录账号快照到 Keychain
sagy add work --email "b@company.com"   # 自动退出 -> 注销 -> 登录新账号并保存
sagy edit work --note Team              # 编辑账号备注（不触碰凭证）
sagy status [--agent codex]             # 查看当前生效账号与状态
sagy rollback [--agent codex]           # 回滚到上一次切换前的凭证
sagy usage [--all] [--json]             # 查看本机所有已安装 Agent 用量、费用估算与剩余额度
sagy hook claude status|enable|disable  # 一键管理 Claude Code 官方配额 statusLine 钩子
sagy config get [--json]                # 查看当前配置
sagy config set <key> <value>           # 修改配置：
                                        #   notifications / quota-alerts / low-quota-alert /
                                        #   refresh-interval / hidden-agents / agent-order /
                                        #   collapsed-agents / hotkey-toggle / hotkey-switch
sagy init                               # 生成 ~/.config/sagy/config.json 默认配置
sagy doctor                             # 环境与 Keychain 槽位自检
```

---

## 目录结构

- `src/`：TypeScript 核心（Node >= 22.18 原生执行，零第三方依赖）
  - `src/agents/scanner.ts`：Agent 真实安装扫描、日志统计、7 日趋势与多账号配额缓存
  - `src/agents/account-adapters.ts`：全 Agent 凭证适配器注册表
  - `src/agents/quota-alerts.ts`：低额度预警、恢复提醒与智能切号建议
  - `src/agents/claude-hook.ts`：Claude Code `statusLine` Hook 一键管理
  - `src/agents/reset-calc.ts`：滚动窗口计算、Token 格式化与等效费用估算
  - `src/switcher.ts` / `src/adapters/`：Keychain 安全读写、快照事务与回滚
- `integrations/menubar/SagyMenuBar.swift`：原生 macOS 状态栏应用（SwiftUI + AppKit + Carbon）
- `integrations/claude-statusline/sagy-claude-hook.mjs`：Claude Code 官方配额采集 Hook
- `scripts/`：`build-app.sh`、`replace-app.sh`、`install-and-restart.sh`
- `tests/`：`node --test` 单元测试

---

## 开发与验证

```bash
npm test          # 运行全部单元测试
npm run build:app # 编译打包并 ad-hoc 签名 dist/Sagy.app
npm run deploy:app # 一键构建、替换 /Applications/Sagy.app 并重启
```

GitHub Actions 在 macOS runner 上自动运行 `npm test` 与 `npm run build:app`；推送 `v*` 标签会自动打包并发布 `Sagy.app.zip` 到 GitHub Releases。

---

## License

[MIT](./LICENSE)
