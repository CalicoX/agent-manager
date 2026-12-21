#!/bin/bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_SRC="$ROOT_DIR/dist/Sagy.app"
APP_DST="/Applications/Sagy.app"

bash "$ROOT_DIR/scripts/build-app.sh"

echo "正在替换 /Applications/Sagy.app 并重启..."
pkill -9 -x Sagy 2>/dev/null || true
sleep 0.3

rm -rf "$APP_DST"
cp -R "$APP_SRC" "$APP_DST"

# Update LaunchAgent path if user enabled launch-at-login
PLIST="$HOME/Library/LaunchAgents/com.sagy.menubar.plist"
if [ -f "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 $APP_DST/Contents/MacOS/Sagy" "$PLIST" 2>/dev/null || true
fi

open "$APP_DST"
echo "✔ 已启动新版 /Applications/Sagy.app (v0.4.0)"
