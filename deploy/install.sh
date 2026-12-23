#!/usr/bin/env sh
set -eu

APP_DIR="${APP_DIR:-/opt/vps-xray-panel}"
REPO="${REPO:-fucakine/blessing-panel}"

echo "=== Blessing运维面板 Linux 通用安装脚本 (Debian/Ubuntu/CentOS/Rocky/Alma/Fedora/Alpine) ==="

if [ -z "${PORT:-}" ]; then
  if [ -r /dev/tty ]; then
    printf "请输入面板监听端口 [默认: 13000]: " > /dev/tty
    read -r INPUT_PORT < /dev/tty || true
    PORT="${INPUT_PORT:-13000}"
  else
    PORT="13000"
  fi
fi

if ! echo "$PORT" | grep -qE '^[0-9]+$' || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "无效的端口号: $PORT（请输入 1-65535 之间的整数）" >&2
  exit 1
fi
echo "将使用监听端口: $PORT"

if command -v apt-get >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y curl tar ca-certificates gnupg build-essential python3 openssl
  if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//;s/\..*//')" -lt 18 ]; then
    echo "[1/4] Installing Node.js 20 (apt)..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  else
    echo "[1/4] Node.js $(node -v) already installed."
  fi
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y curl tar ca-certificates gcc gcc-c++ make python3 openssl
  if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//;s/\..*//')" -lt 18 ]; then
    echo "[1/4] Installing Node.js 20 (dnf)..."
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  else
    echo "[1/4] Node.js $(node -v) already installed."
  fi
elif command -v yum >/dev/null 2>&1; then
  yum install -y curl tar ca-certificates gcc gcc-c++ make python3 openssl
  if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//;s/\..*//')" -lt 18 ]; then
    echo "[1/4] Installing Node.js 20 (yum)..."
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    yum install -y nodejs
  else
    echo "[1/4] Node.js $(node -v) already installed."
  fi
elif command -v apk >/dev/null 2>&1; then
  echo "[1/4] Installing Node.js & build tools (apk)..."
  apk add --no-cache nodejs npm python3 make g++ sqlite-dev openssl curl tar ca-certificates bash
else
  echo "不支持的包管理器，请使用 Debian/Ubuntu/CentOS/Rocky/AlmaLinux/Fedora/Alpine 或手动安装 Node.js 20。" >&2
  exit 1
fi

mkdir -p "$APP_DIR"
if [ -f "./package.json" ] && [ -d "./src" ]; then
  cp -r ./* "$APP_DIR"/
else
  echo "[2/4] Downloading Blessing运维面板 from GitHub ($REPO)..."
  TMP_TAR=$(mktemp /tmp/blessing-panel.XXXXXX.tar.gz)
  TAR_URL="https://github.com/${REPO}/archive/refs/heads/main.tar.gz"
  LATEST_TAG=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)
  if [ -n "$LATEST_TAG" ]; then
    TAR_URL="https://github.com/${REPO}/archive/refs/tags/${LATEST_TAG}.tar.gz"
    echo "使用最新发布版本: $LATEST_TAG"
  fi
  curl -fsSL "$TAR_URL" -o "$TMP_TAR"
  tar -xzf "$TMP_TAR" -C "$APP_DIR" --strip-components=1
  rm -f "$TMP_TAR"
fi
cd "$APP_DIR"

echo "[2/4] Installing dependencies & building..."
npm install
npm run build:node

JWT_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
NODE_BIN=$(command -v node)

if command -v systemctl >/dev/null 2>&1; then
  echo "[3/4] Creating systemd service..."
  cat > /etc/systemd/system/vps-panel.service <<EOF
[Unit]
Description=Blessing运维面板
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=PORT=$PORT
Environment=DB_PATH=$APP_DIR/data/panel.db
Environment=JWT_SECRET=$JWT_SECRET
Environment=ENCRYPTION_KEY=$ENCRYPTION_KEY
ExecStart=$NODE_BIN $APP_DIR/dist/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable vps-panel
  systemctl restart vps-panel
elif command -v rc-service >/dev/null 2>&1; then
  echo "[3/4] Creating OpenRC service..."
  mkdir -p "$APP_DIR/data"
  cat > /etc/init.d/vps-panel <<EOF
#!/sbin/openrc-run
name="vps-panel"
description="Blessing运维面板"
directory="$APP_DIR"
command="$NODE_BIN"
command_args="$APP_DIR/dist/server.js"
command_background=true
pidfile="/run/vps-panel.pid"

start_pre() {
  export NODE_ENV=production
  export PORT=$PORT
  export DB_PATH=$APP_DIR/data/panel.db
  export JWT_SECRET=$JWT_SECRET
  export ENCRYPTION_KEY=$ENCRYPTION_KEY
}

depend() {
  need net
}
EOF
  chmod +x /etc/init.d/vps-panel
  rc-update add vps-panel default
  rc-service vps-panel restart
else
  echo "未检测到 systemd 或 OpenRC，请手动启动: NODE_ENV=production PORT=$PORT DB_PATH=$APP_DIR/data/panel.db JWT_SECRET=$JWT_SECRET ENCRYPTION_KEY=$ENCRYPTION_KEY $NODE_BIN $APP_DIR/dist/server.js"
fi

if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd --permanent --add-port="${PORT}/tcp" >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
fi

cat > /usr/local/bin/blessing-panel <<EOF
#!/usr/bin/env sh
cd "$APP_DIR" && DB_PATH="$APP_DIR/data/panel.db" exec "$NODE_BIN" "$APP_DIR/dist/server.js" "\$@"
EOF
chmod +x /usr/local/bin/blessing-panel

echo "[4/4] Done! Panel is running on http://0.0.0.0:$PORT"
echo "Default login: admin / admin123"
echo "CLI 命令: blessing-panel --reset-password <新密码> | blessing-panel --set-port <端口号>"
