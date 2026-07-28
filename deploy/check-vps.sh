#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/brankas"
PORT="${PORT:-3002}"

echo ""
echo "  Brankas — Cek VPS"
echo "  ================="

check() {
  if eval "$2" >/dev/null 2>&1; then
    echo "  [OK] $1"
  else
    echo "  [!!] $1"
  fi
}

check "Node.js 24 runtime terpasang" "/opt/node-v24/bin/node --version | grep -Eq '^v24\\.'"
check "Service brankas aktif" "systemctl is-active --quiet brankas"
check "API /api/ping" "curl -fsS http://127.0.0.1:${PORT}/api/ping"
check "secrets.json ada" "test -f $APP_DIR/data/secrets.json"
check "Folder files ada" "test -d $APP_DIR/data/files"
check "Folder thumbs ada" "test -d $APP_DIR/data/thumbs"

if [[ -f "$APP_DIR/data/brankas.db" ]] && command -v sqlite3 >/dev/null 2>&1; then
  FL=$(sqlite3 "$APP_DIR/data/brankas.db" "SELECT COUNT(*) FROM files;" 2>/dev/null || echo 0)
  PH=$(sqlite3 "$APP_DIR/data/brankas.db" "SELECT COUNT(*) FROM files WHERE kind='photo';" 2>/dev/null || echo 0)
  VD=$(sqlite3 "$APP_DIR/data/brankas.db" "SELECT COUNT(*) FROM files WHERE kind='video';" 2>/dev/null || echo 0)
  DC=$(sqlite3 "$APP_DIR/data/brankas.db" "SELECT COUNT(*) FROM files WHERE kind='document';" 2>/dev/null || echo 0)
  echo "  [..] Total: $FL | Foto: $PH | Video: $VD | Dokumen: $DC"
fi

check "Tunnel cloudflared aktif" "systemctl is-active --quiet cloudflared-inz || systemctl is-active --quiet cloudflared"

if [[ -f "$APP_DIR/data/tunnel.json" ]]; then
  HOSTNAME=$(grep -o '"hostname":"[^"]*"' "$APP_DIR/data/tunnel.json" | head -1 | cut -d'"' -f4 || true)
  if [[ -n "$HOSTNAME" ]]; then
    echo ""
    echo "  URL publik: https://${HOSTNAME}"
  fi
fi

echo ""
systemctl --no-pager status brankas 2>/dev/null | head -5 || true
echo ""
