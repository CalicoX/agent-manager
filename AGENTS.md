# sagy 项目开发与更新流程（AGENTS.md）

本项目是 macOS 下的 **Antigravity (`agy` CLI + Desktop App) 双账号一键切换** 与 **本机 AI Agent 剩余额度监控** 工具，由零第三方依赖的 TypeScript 核心 + 原生 SwiftUI 状态栏应用（`Sagy.app`）组成。

---

## 一、核心目录结构

- `src/`：TypeScript 核心逻辑（Node >= 22.18 原生执行，零第三方运行时依赖）
  - `src/config.ts`：默认配置与 Keychain 槽位（主槽位 `gemini / antigravity-unified`）
  - `src/switcher.ts`：双账号快照保存、回写刷新 Token、回滚与切换事务
  - `src/adapters/keychain.ts`：通过 `security -i`（stdin 写入，不进 `ps`）安全读写 macOS Keychain
  - `src/adapters/desktop.ts`：Antigravity Desktop 优雅退出/重启与可选状态同步
  - `src/agents/scanner.ts`：全量扫描本机 Agent CLI / `.app` / IDE 扩展、官方 `agy usage --json` 采集与多账号配额缓存
  - `src/format.ts` / `src/cli.ts`：终端输出与 CLI 命令入口
- `integrations/menubar/SagyMenuBar.swift`：原生 macOS 状态栏下拉应用源码（SwiftUI + AppKit `FloatingMenuPanel`）
- `scripts/build-app.sh`：编译并打包签名 `dist/Sagy.app`（内嵌 `bin/` 和 `src/`）
- `scripts/replace-app.sh`：停止旧进程、替换 `/Applications/Sagy.app`、同步开机自启 plist 并重启
- `tests/`：`node --test` 单元测试

---

## 二、标准更新与部署流程（每次改动必走）

### 1. 递增版本号（确保 UI 可一眼确认已更新）
改动涉及应用行为或界面时，同步更新以下 4 处版本号：
1. `package.json` 中的 `"version"`
2. `integrations/menubar/SagyMenuBar.swift` 顶部标题栏的 `"vX.Y.Z"`
3. `scripts/build-app.sh` 中 `Info.plist` 的 `CFBundleShortVersionString` 与 `CFBundleVersion`
4. `scripts/replace-app.sh` 末尾日志中的版本提示

### 2. 编译打包并运行测试
```bash
npm run build:app && npm test
```
说明：
- `npm run build:app` 会先 `rm -rf dist/Sagy.app`，再调用 `swiftc` 编译（使用 `-module-cache-path /tmp/sagy-swift-cache`），拷贝 `bin/` 与 `src/` 到 `Resources/sagy-core/`，最后执行 `codesign --force --deep --sign - dist/Sagy.app`。
- `npm test` 必须全部通过才可替换线上应用。

### 3. 替换 `/Applications/Sagy.app` 并重启
```bash
bash scripts/replace-app.sh
```
说明：
- 该脚本会自动执行：`pkill -9 -x Sagy` → 删除旧 `/Applications/Sagy.app` → 拷贝新 `dist/Sagy.app` → 更新 `~/Library/LaunchAgents/com.sagy.menubar.plist`（如果已开启开机自启）→ `open /Applications/Sagy.app`。
- 完成后点击顶部闪电图标，确认标题栏版本号已更新为最新 `vX.Y.Z`。

> 如果只需要一行命令完成构建 + 替换 + 重启，也可以直接运行：`npm run deploy:app`（调用 `scripts/install-and-restart.sh`）。

---

## 三、开发约束与踩坑记录（务必遵守）

1. **禁止原地覆写 Mach-O 而不重签**
   - Apple Silicon macOS 上原地覆写已有 `.app` 二进制会被 AMFI 静默杀掉（`SIGKILL`），因此 `build-app.sh` 必须先 `rm -rf dist/Sagy.app` 并在末尾执行 `codesign --force --deep --sign -`。
2. **避免双副本冲突（Bundle ID: `com.sagy.menubar`）**
   - macOS LaunchServices 会优先拉起 `/Applications/Sagy.app`；每次更新后必须同步替换 `/Applications/Sagy.app`，不要只开 `dist/Sagy.app`。
3. **SwiftUI 代码不要使用 `@State` 宏**
   - 新版 Xcode SDK 的 `@State` 依赖 `swift-plugin-server` 外部宏进程，在受限/沙箱环境下会触发嵌套 `sandbox-exec` 失败。所有视图状态统一放在 `SagyStore: ObservableObject` 上用 `@Published` + `@ObservedObject`。
4. **保持单实例与精准定位**
   - 状态栏应用通过内核级 `flock("/tmp/sagy-menubar-<uid>.lock")` 强制单实例，重复启动时通过 `DistributedNotificationCenter` 唤醒已有实例面板后立即退出。
   - 下拉面板使用无边框毛玻璃 `FloatingMenuPanel`（关闭 `hosting.sizingOptions`），点击时以 `NSEvent.mouseLocation` + `screen.visibleFrame.maxY` 锚定位置，防止在多图标/菜单栏管理工具/刘海屏下跑偏；顶部状态栏仅保留纯图标（不显示文字）。
5. **Agent 扫描严禁误报**
   - 严禁仅凭 `~/.claude`、`~/.codex`、`~/.cursor` 或 `~/Library/Application Support/...` 等残留目录判断为“已安装”；必须检测到真实可执行 CLI、`.app` 或已安装 IDE 扩展才计入 `installed: true`。
   - `ChatGPT.app` 归并到 `OpenAI Codex` 的 `App` 表面，不单独展示重复卡片。
6. **Antigravity 认证槽位与剩余额度规范**
   - 主 Keychain 槽位为 `service="gemini"`, `account="antigravity-unified"`（`antigravity` 作为可选兼容槽位）。
   - 添加第 2 个账号时通过 `Terminal.app` 提供真实 TTY 执行 `agy logout` + `agy login`，避免无 TTY 管道卡死。
   - 配额优先调用官方 `agy usage --json`，按账号别名分别缓存到 `~/.config/sagy/telemetry/antigravity-accounts.json`，UI 与 CLI 统一展示**剩余额度（`剩余 XX%`）**而非已用比例（`>40%` 绿、`16%~40%` 橙、`≤15%` 红）。
