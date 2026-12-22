# Agent Manager 项目开发与更新流程（AGENTS.md）

本项目是 macOS 下的 **AI Coding Agent 多账号一键切换** 与 **剩余额度监控** 工具（原名 `sagy`），由零第三方依赖的 TypeScript 核心 + 原生 SwiftUI 状态栏应用（`Agent Manager.app`）组成。

---

## 一、核心目录结构

- `src/`：TypeScript 核心逻辑（Node >= 22.18 原生执行，零第三方运行时依赖）
  - `src/config.ts`：默认配置、旧版 `~/.config/sagy` 自动迁移与 Keychain 槽位（主槽位 `gemini / antigravity-unified`）
  - `src/switcher.ts`：多账号快照保存、回写刷新 Token、回滚与切换事务
  - `src/adapters/keychain.ts`：通过 `security -i`（stdin 写入，不进 `ps`）安全读写 macOS Keychain（兼容 `sagy.profile.*` 旧前缀回退）
  - `src/adapters/desktop.ts`：Antigravity Desktop 优雅退出/重启与可选状态同步
  - `src/agents/scanner.ts`：扫描总控与统一对外出口
  - `src/agents/scanners/`：共享工具（`common.ts`）与各 Agent 独立扫描器（`antigravity.ts`、`claude-code.ts`、`codex.ts`、`gemini-cli.ts`、`opencode.ts`、`spec-agents.ts`）
  - `src/format.ts` / `src/cli.ts`：终端输出、CSV 导出与 CLI 命令入口（`agent-manager` / `amgr`）
- `integrations/menubar/Sources/`：原生 macOS 状态栏下拉应用模块化源码（SwiftUI + AppKit `FloatingMenuPanel` + Carbon 全局快捷键）
- `integrations/menubar/AppIcon.icns`：应用图标
- `packaging/homebrew/agent-manager.rb`：Homebrew Cask 模板
- `scripts/build-app.sh`：编译并打包签名 `dist/Agent Manager.app`（支持 `ARCH=universal`，版本号自动读取 `package.json`）
- `scripts/replace-app.sh`：停止旧进程（含旧 `Sagy`）、替换 `/Applications/Agent Manager.app`、迁移自启 plist 并重启
- `tests/`：`node --test` 单元测试

---

## 二、标准更新与部署流程（每次改动必走）

### 1. 递增版本号（单一数据源：`package.json`）
更新 `package.json` 中的 `"version"`（`scripts/build-app.sh` 与 `scripts/replace-app.sh` 会自动读取，无需多处手改；可按需同步 `integrations/menubar/Sources/SingleInstance.swift` 中的回退值与 `packaging/homebrew/agent-manager.rb`）。

### 2. 编译打包并运行测试
```bash
npm run build:app && npm test
```

### 3. 替换 `/Applications/Agent Manager.app` 并重启
```bash
bash scripts/replace-app.sh
```

> 一行完成构建 + 替换 + 重启：`npm run deploy:app`。

---

## 三、开发约束与踩坑记录（务必遵守）

1. **禁止原地覆写 Mach-O 而不重签**（必须先 `rm -rf` 再 `codesign --force --deep --sign -`）。
2. **避免双副本冲突（Bundle ID: `com.agentmanager.menubar`）**，同步替换 `/Applications/Agent Manager.app`。
3. **SwiftUI 代码不要使用 `@State` 宏**，统一放在 `AgentManagerStore: ObservableObject` 上用 `@Published` + `@ObservedObject`。
4. **保持单实例与精准定位**：内核级 `flock("/tmp/agent-manager-menubar-<uid>.lock")`，顶部状态栏仅保留纯图标。
5. **所有动画使用 `easeInOut` / `easeInEaseOut` 纯渐显（`.opacity`）**，不要加位移飞入。
6. **Agent 扫描严禁误报**：必须检测到真实可执行 CLI、`.app` 或已安装 IDE 扩展才计入 `installed: true`。
7. **Antigravity 认证槽位与剩余额度规范**：主 Keychain 槽位 `service="gemini"`, `account="antigravity-unified"`；UI 与 CLI 统一展示**剩余额度（`剩余 XX%`）**（`>40%` 绿、`16%~40%` 橙、`≤15%` 红）。
