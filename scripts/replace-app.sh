#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_SRC="$ROOT_DIR/dist/Agent Manager.app"
APP_DST="/Applications/Agent Manager.app"
LEGACY_APP="/Applications/Sagy.app"

if [ ! -d "$APP_SRC" ]; then
  echo "未找到 $APP_SRC，请先运行 npm run build:app"
  exit 1
fi

pkill -9 -x AgentManager 2>/dev/null || true
pkill -9 -x Sagy 2>/dev/null || true
sleep 0.3

rm -rf "$LEGACY_APP" "$APP_DST"
cp -R "$APP_SRC" "$APP_DST"

# Migrate legacy LaunchAgent plist if user enabled launch-at-login
LEGACY_PLIST="$HOME/Library/LaunchAgents/com.sagy.menubar.plist"
PLIST="$HOME/Library/LaunchAgents/com.agentmanager.menubar.plist"
if [ -f "$LEGACY_PLIST" ] && [ ! -f "$PLIST" ]; then
  mv "$LEGACY_PLIST" "$PLIST"
  /usr/libexec/PlistBuddy -c "Set :Label com.agentmanager.menubar" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $APP_DST/Contents/MacOS/AgentManager" "$PLIST" 2>/dev/null || true
elif [ -f "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $APP_DST/Contents/MacOS/AgentManager" "$PLIST" 2>/dev/null || true
  rm -f "$LEGACY_PLIST" 2>/dev/null || true
fi

APP_VERSION="$(node -p "require('$ROOT_DIR/package.json').version" 2>/dev/null || echo unknown)"
open "$APP_DST"
echo "✔ 已替换为新版 /Applications/Agent Manager.app (v${APP_VERSION}) 并启动"
