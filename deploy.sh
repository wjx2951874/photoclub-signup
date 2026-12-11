#!/usr/bin/env bash
# 摄影社招新报名系统 —— 一键部署脚本
# 用法：把整个目录传到服务器（或 git clone），然后在目录里执行：
#   sudo bash deploy.sh
set -euo pipefail

APP_NAME="photoclub-signup"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="/opt/${APP_NAME}"
RUN_USER="${SUDO_USER:-$USER}"
PORT="${PORT:-3000}"

echo ""
echo "  摄影社招新报名系统 · 部署"
echo "  ------------------------------"

# ---------- 1. Node ----------
echo "==> 1/5 检查 Node.js"
if ! command -v node >/dev/null 2>&1; then
  echo "    没装 Node，尝试自动安装 Node 20 ..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    yum install -y nodejs
  else
    echo "    自动安装失败，请手动装 Node.js 18+ 后再运行本脚本"
    exit 1
  fi
fi
NODE_BIN="$(command -v node)"
echo "    Node $(node -v)  ($NODE_BIN)"

# ---------- 2. 复制代码 ----------
echo "==> 2/5 复制程序到 ${APP_DIR}"
mkdir -p "${APP_DIR}/data/uploads"
if [ "${SRC_DIR}" = "${APP_DIR}" ]; then
  # 源码目录就是运行目录（例如直接 clone 到 /opt/photoclub-signup）
  # 这种情况一个文件都不用动，动了反而会把自己删掉
  echo "    源码目录即运行目录，跳过复制"
else
  cp -f "${SRC_DIR}/server.js" "${APP_DIR}/"
  cp -f "${SRC_DIR}/config.example.json" "${APP_DIR}/"
  rm -rf "${APP_DIR}/public"
  cp -r "${SRC_DIR}/public" "${APP_DIR}/"
  # 设备型号表（公开数据，随代码一起更新）
  if [ -f "${SRC_DIR}/data/devices.json" ]; then
    cp -f "${SRC_DIR}/data/devices.json" "${APP_DIR}/data/devices.json"
  fi
fi
# 样例名单只在没有真实名单时补一份，绝不覆盖已有数据
if [ ! -f "${APP_DIR}/data/whitelist.csv" ] && [ -f "${SRC_DIR}/data/whitelist.sample.csv" ]; then
  cp -f "${SRC_DIR}/data/whitelist.sample.csv" "${APP_DIR}/data/whitelist.csv"
  echo "    已放一份样例名单，记得替换成真实名单"
fi
chown -R "${RUN_USER}:${RUN_USER}" "${APP_DIR}"

# ---------- 3. 配置 ----------
echo "==> 3/5 准备配置"
if [ ! -f "${APP_DIR}/config.json" ]; then
  cp "${APP_DIR}/config.example.json" "${APP_DIR}/config.json"
  chown "${RUN_USER}:${RUN_USER}" "${APP_DIR}/config.json"
  echo "    已生成 config.json —— 请编辑它改后台口令：${APP_DIR}/config.json"
else
  echo "    config.json 已存在，保持不动"
fi

# ---------- 4. systemd ----------
echo "==> 4/5 注册开机自启服务"
cat > "/etc/systemd/system/${APP_NAME}.service" <<EOF
[Unit]
Description=Photoclub Signup (Node)
After=network.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${APP_DIR}
Environment=PORT=${PORT}
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${APP_NAME}" >/dev/null 2>&1
systemctl restart "${APP_NAME}"
sleep 1

# ---------- 5. 收尾 ----------
echo "==> 5/5 检查状态"
if systemctl is-active --quiet "${APP_NAME}"; then
  IP="$(curl -s --max-time 5 https://api.ipify.org || echo '<服务器IP>')"
  echo ""
  echo "  ✅ 部署完成"
  echo "  ------------------------------"
  echo "  报名页   http://${IP}:${PORT}/"
  echo "  后台     http://${IP}:${PORT}/admin"
  echo "  配置     ${APP_DIR}/config.json"
  echo "  名单     ${APP_DIR}/data/whitelist.csv"
  echo "  数据     ${APP_DIR}/data/answers.jsonl"
  echo ""
  echo "  下一步："
  echo "   1) 改 ${APP_DIR}/config.json 里的 adminPassword"
  echo "   2) 用真实名单替换 data/whitelist.csv（改完自动生效，不用重启）"
  echo "   3) 云服务器安全组放行 ${PORT} 端口"
  echo "   4) 想用域名 + https，见 README 的 Nginx 部分"
  echo ""
else
  echo "  ❌ 启动失败，看日志： journalctl -u ${APP_NAME} -n 50 --no-pager"
  exit 1
fi