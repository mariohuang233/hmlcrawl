#!/bin/sh
set -eu

LABEL="com.hmlcrawl.mobile"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT_DIR=$(dirname "$SCRIPT_DIR")
PYTHON_BIN=$(command -v python3 || true)

if [ -z "$PYTHON_BIN" ]; then
  echo "未找到 python3，请先在越狱环境中安装 Python。"
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  echo "请使用 sudo 或切换 root 后运行：sh scripts/install_ios_launchd.sh"
  exit 1
fi

if [ -d /var/jb/Library/LaunchDaemons ]; then
  PLIST_DIR=/var/jb/Library/LaunchDaemons
else
  PLIST_DIR=/Library/LaunchDaemons
fi

mkdir -p "$PROJECT_DIR/mobile_data" "$PLIST_DIR"
PLIST_PATH="$PLIST_DIR/$LABEL.plist"
LOG_PATH="$PROJECT_DIR/mobile_data/launchd.log"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$PYTHON_BIN</string>
    <string>$PROJECT_DIR/scripts/mobile_crawler.py</string>
    <string>--daemon</string>
    <string>--source</string><string>iphone</string>
  </array>
  <key>WorkingDirectory</key><string>$PROJECT_DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG_PATH</string>
  <key>StandardErrorPath</key><string>$LOG_PATH</string>
</dict></plist>
EOF

chmod 644 "$PLIST_PATH"
chown root:wheel "$PLIST_PATH" 2>/dev/null || true
launchctl bootout "system/$LABEL" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
if ! launchctl bootstrap system "$PLIST_PATH" 2>/dev/null; then
  launchctl load -w "$PLIST_PATH"
fi

echo "安装完成：系统会自动启动并在进程退出后重新拉起采集程序。"
echo "日志位置：$LOG_PATH"
