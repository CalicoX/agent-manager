#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Agent Manager"
EXEC_NAME="AgentManager"
APP_DIR="$ROOT_DIR/dist/${APP_NAME}.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RES_DIR="$CONTENTS_DIR/Resources"
CACHE_DIR="/tmp/agent-manager-swift-cache"

rm -rf "$APP_DIR" "$ROOT_DIR/dist/Sagy.app"
mkdir -p "$MACOS_DIR" "$RES_DIR/agent-manager-core" "$CACHE_DIR"

echo "1/4 编译 SwiftUI 状态栏下拉面板..."
swiftc \
  -O \
  -module-cache-path "$CACHE_DIR" \
  "$ROOT_DIR/integrations/menubar/AgentManagerMenuBar.swift" \
  -o "$MACOS_DIR/$EXEC_NAME" \
  -framework Cocoa \
  -framework SwiftUI \
  -framework Carbon

echo "2/4 写入 Info.plist、应用图标与内嵌核心..."
cat > "$CONTENTS_DIR/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Agent Manager</string>
  <key>CFBundleExecutable</key>
  <string>AgentManager</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.agentmanager.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Agent Manager</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.5.2</string>
  <key>CFBundleVersion</key>
  <string>21</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

# Copy custom Nano Banana app icon (.icns for Finder/Spotlight + 128px PNG for popover header)
if [ -f "$ROOT_DIR/integrations/menubar/AppIcon.icns" ]; then
  cp "$ROOT_DIR/integrations/menubar/AppIcon.icns" "$RES_DIR/AppIcon.icns"
fi
if [ -f "$ROOT_DIR/integrations/menubar/app-icon-128.png" ]; then
  cp "$ROOT_DIR/integrations/menubar/app-icon-128.png" "$RES_DIR/app-icon-128.png"
fi

# Copy self-contained core into Resources so Agent Manager.app works even after moving to /Applications
rm -rf "$RES_DIR/agent-manager-core"
mkdir -p "$RES_DIR/agent-manager-core/integrations/claude-statusline"
cp -R "$ROOT_DIR/bin" "$ROOT_DIR/src" "$ROOT_DIR/package.json" "$RES_DIR/agent-manager-core/"
cp "$ROOT_DIR/integrations/claude-statusline/sagy-claude-hook.mjs" "$RES_DIR/agent-manager-core/integrations/claude-statusline/"

NODE_PATH="$(command -v node || true)"
cat > "$RES_DIR/runtime.json" <<EOF
{
  "nodePath": "${NODE_PATH}",
  "repoDir": "${ROOT_DIR}"
}
EOF

echo "3/4 执行本地签名 (ad-hoc codesign)..."
codesign --force --deep --sign - "$APP_DIR"

echo "4/4 构建完成: $APP_DIR"
echo "启动方式: pkill -x AgentManager || true; open \"$APP_DIR\""
