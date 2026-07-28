#!/usr/bin/env bash
set -euo pipefail

# Tambah subdomain Brankas ke Cloudflare Tunnel
# Jalankan: sudo BRANKAS_HOSTNAME=brankas.domain.com bash deploy/setup-tunnel.sh

HOSTNAME="${BRANKAS_HOSTNAME:-}"
LOCAL_PORT="${BRANKAS_PORT:-3002}"
CF_DIR="/etc/cloudflared"
CONFIG_FILE="$CF_DIR/config.yml"
APP_DIR="/opt/brankas"

if [[ -z "$HOSTNAME" ]]; then
  echo "  Set hostname: sudo BRANKAS_HOSTNAME=brankas.domain.com bash deploy/setup-tunnel.sh"
  exit 1
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Jalankan sebagai root: sudo BRANKAS_HOSTNAME=$HOSTNAME bash deploy/setup-tunnel.sh"
  exit 1
fi

echo ""
echo "  Brankas - Setup Cloudflare Tunnel"
echo "  ================================="
echo "  Hostname: $HOSTNAME -> port $LOCAL_PORT"
echo ""

if ! curl -fsS "http://127.0.0.1:${LOCAL_PORT}/api/ping" >/dev/null 2>&1; then
  echo "  Server belum jalan di port ${LOCAL_PORT}."
  echo "  Jalankan: sudo systemctl start brankas"
  exit 1
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "  Memasang cloudflared..."
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) CF_DEB="cloudflared-linux-amd64.deb" ;;
    aarch64|arm64) CF_DEB="cloudflared-linux-arm64.deb" ;;
    *) echo "  Arsitektur tidak didukung: $ARCH"; exit 1 ;;
  esac
  curl -fsSL -o /tmp/cloudflared.deb \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/${CF_DEB}"
  dpkg -i /tmp/cloudflared.deb
  rm -f /tmp/cloudflared.deb
fi

mkdir -p "$CF_DIR"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "  Config tunnel belum ada. Login Cloudflare dulu:"
  cloudflared tunnel login

  TUNNEL_NAME="brankas"
  echo "  Membuat tunnel '$TUNNEL_NAME'..."
  CREATE_OUT=$(cloudflared tunnel create "$TUNNEL_NAME" 2>&1)
  TUNNEL_ID=$(echo "$CREATE_OUT" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)

  CRED_FILE="$CF_DIR/${TUNNEL_ID}.json"
  if [[ ! -f "$CRED_FILE" ]]; then
    USER_CRED="$HOME/.cloudflared/${TUNNEL_ID}.json"
    [[ -f "$USER_CRED" ]] && cp "$USER_CRED" "$CRED_FILE" && chmod 600 "$CRED_FILE"
  fi

  cat > "$CONFIG_FILE" <<EOF
tunnel: $TUNNEL_ID
credentials-file: $CRED_FILE

ingress:
  - hostname: $HOSTNAME
    service: http://127.0.0.1:$LOCAL_PORT
  - service: http_status:404
EOF
else
  if grep -q "hostname: $HOSTNAME" "$CONFIG_FILE" 2>/dev/null; then
    echo "  Hostname $HOSTNAME sudah ada di config."
  else
    echo "  Menambah $HOSTNAME ke tunnel yang sudah ada..."
    TUNNEL_ID=$(grep '^tunnel:' "$CONFIG_FILE" | awk '{print $2}')
    cloudflared tunnel route dns "$TUNNEL_ID" "$HOSTNAME" 2>/dev/null || \
      cloudflared tunnel route dns "$(cloudflared tunnel list 2>/dev/null | awk 'NR>1 {print $2; exit}')" "$HOSTNAME" || true

    TMP=$(mktemp)
    awk -v host="$HOSTNAME" -v port="$LOCAL_PORT" '
      /^ingress:/ { print; print "  - hostname: " host; print "    service: http://127.0.0.1:" port; next }
      { print }
    ' "$CONFIG_FILE" > "$TMP"
    mv "$TMP" "$CONFIG_FILE"
  fi
fi

cloudflared tunnel route dns "$(grep '^tunnel:' "$CONFIG_FILE" | awk '{print $2}')" "$HOSTNAME" 2>/dev/null || true

if systemctl list-unit-files | grep -q cloudflared-inz; then
  systemctl restart cloudflared-inz
  SERVICE="cloudflared-inz"
elif systemctl list-unit-files | grep -q cloudflared; then
  systemctl restart cloudflared
  SERVICE="cloudflared"
else
  cp "$APP_DIR/deploy/cloudflared.service" /etc/systemd/system/cloudflared.service
  systemctl daemon-reload
  systemctl enable cloudflared
  systemctl restart cloudflared
  SERVICE="cloudflared"
fi

mkdir -p "$APP_DIR/data"
cat > "$APP_DIR/data/tunnel.json" <<EOF
{"hostname":"$HOSTNAME","localPort":$LOCAL_PORT,"updatedAt":"$(date -Iseconds)"}
EOF
chown brankas:brankas "$APP_DIR/data/tunnel.json" 2>/dev/null || true

echo ""
echo "  ======================================"
echo "  SETUP SELESAI!"
echo "  URL: https://$HOSTNAME"
echo "  Cek: sudo systemctl status $SERVICE"
echo "  ======================================"
echo ""
