#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_SRC="$ROOT_DIR/dist/Sagy.app"
APP_DST="/Applications/Sagy.app"

if [ ! -d "$APP_SRC" ]; then
  echo "未找到 $APP_SRC，请先运行 npm run build:app"
  exit 1
fi

pkill -9 -x Sagy 2>/dev/null || true
sleep 0.3

rm -rf "$APP_DST"
cp -R "$APP_SRC" "$APP_DST"

PLIST="$HOME/Library/LaunchAgents/com.sagy.menubar.plist"
if [ -f "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $APP_DST/Contents/MacOS/Sagy" "$PLIST" 2>/dev/null || true
fi

open "$APP_DST"
echo "✔ 已替换为新版 /Applications/Sagy.app (v0.4.2) 并启动"
