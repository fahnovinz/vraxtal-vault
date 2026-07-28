#!/usr/bin/env bash
set -euo pipefail

# Install Brankas di Ubuntu/Debian VPS
# Jalankan: sudo bash deploy/install-vps.sh

APP_DIR="/opt/brankas"
APP_USER="brankas"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Jalankan sebagai root: sudo bash deploy/install-vps.sh"
  exit 1
fi

echo ""
echo "  Brankas - Install VPS"
echo "  ====================="

apt-get update -qq
apt-get install -y curl ca-certificates rsync build-essential python3

chmod +x "$APP_DIR/deploy/install-node-runtime.sh"
bash "$APP_DIR/deploy/install-node-runtime.sh"
export PATH="/opt/node-v24/bin:$PATH"

if ! id "$APP_USER" &>/dev/null; then
  useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi

mkdir -p "$APP_DIR/data/files" "$APP_DIR/data/thumbs" "$APP_DIR/data/staging" "$APP_DIR/backups"

if [[ ! -f "$APP_DIR/server.js" ]]; then
  echo "  server.js tidak ditemukan di $APP_DIR"
  echo "  Upload dulu dari PC: .\\deploy\\upload-ke-vps.ps1 -VpsIp IP_VPS"
  exit 1
fi

chmod +x "$APP_DIR/deploy/"*.sh 2>/dev/null || true

chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 700 "$APP_DIR/data"
chmod 700 "$APP_DIR/data/files" 2>/dev/null || true
chmod 700 "$APP_DIR/data/thumbs" 2>/dev/null || true
[[ -f "$APP_DIR/data/secrets.json" ]] && chmod 600 "$APP_DIR/data/secrets.json"

if [[ ! -f "$APP_DIR/data/secrets.json" ]]; then
  echo ""
  echo "  PERINGATAN: data/secrets.json belum ada!"
  echo "  Buat password di VPS:"
  echo "    sudo bash deploy/setup-secrets-vps.sh"
  echo ""
fi

cd "$APP_DIR"
echo "  npm install (butuh beberapa menit untuk sharp)..."
if [[ -f package-lock.json ]]; then
  sudo -u "$APP_USER" env PATH=/opt/node-v24/bin:/usr/local/bin:/usr/bin:/bin \
    /opt/node-v24/bin/npm ci --omit=dev
else
  sudo -u "$APP_USER" env PATH=/opt/node-v24/bin:/usr/local/bin:/usr/bin:/bin \
    /opt/node-v24/bin/npm install --omit=dev
fi

# App code is read-only to the nologin runtime account. Only data is writable;
# backup artifacts stay root-owned but group-readable for the status endpoint.
chown root:"$APP_USER" "$APP_DIR"
find "$APP_DIR" -mindepth 1 -maxdepth 1 ! -name data ! -name backups \
  -exec chown -R root:"$APP_USER" {} +
find "$APP_DIR" \( -path "$APP_DIR/data" -o -path "$APP_DIR/backups" -o -path "$APP_DIR/node_modules" \) -prune \
  -o -type d -exec chmod 750 {} + \
  -o -type f -exec chmod 640 {} +
find "$APP_DIR/deploy" -maxdepth 1 -type f -name '*.sh' -exec chmod 750 {} +
chmod 750 "$APP_DIR"
chown -R root:"$APP_USER" "$APP_DIR/node_modules"
chown -R "$APP_USER:$APP_USER" "$APP_DIR/data"
find "$APP_DIR/data" -type d -exec chmod 700 {} +
find "$APP_DIR/data" -type f -exec chmod 600 {} +
chown -R root:"$APP_USER" "$APP_DIR/backups"
find "$APP_DIR/backups" -type d -exec chmod 750 {} +
find "$APP_DIR/backups" -type f -exec chmod 640 {} +

cp "$APP_DIR/deploy/brankas.service" /etc/systemd/system/brankas.service
install -d -m 0755 /etc/systemd/system/brankas.service.d
install -m 0644 "$APP_DIR/deploy/vault-priority.conf" \
  /etc/systemd/system/brankas.service.d/vault-priority.conf
systemctl daemon-reload
systemctl enable brankas
systemctl restart brankas

sleep 2
if curl -fsS "http://127.0.0.1:3002/api/ping" >/dev/null 2>&1; then
  echo "  Server aktif di http://127.0.0.1:3002"
else
  echo "  Server belum merespons — cek: journalctl -u brankas -n 30"
fi

systemctl --no-pager status brankas || true
echo ""
echo "  Langkah berikutnya:"
echo "    1. sudo bash deploy/setup-secrets-vps.sh  (buat master password)"
echo "    2. sudo BRANKAS_HOSTNAME=brankas.domain.com bash deploy/setup-tunnel.sh"
echo "    3. bash deploy/check-vps.sh"
echo ""
