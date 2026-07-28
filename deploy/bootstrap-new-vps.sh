#!/usr/bin/env bash
# Bootstrap VPS baru untuk VRAXTAL VAULT (Ubuntu 22.04+)
# Dipanggil dari migrate-vps.ps1 sebagai root.
set -euo pipefail

APP_DIR="/opt/brankas"
APP_USER="brankas"
LAPTOP_IP="${LAPTOP_IP:-}"
HOSTNAME_OS="${HOSTNAME_OS:-vraxtal.site}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

echo "=== Bootstrap vault on $(hostname) ==="

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y curl ca-certificates rsync build-essential python3 ufw fail2ban sqlite3 \
  unattended-upgrades

# Hostname (opsional)
if [[ -n "$HOSTNAME_OS" ]]; then
  hostnamectl set-hostname "$HOSTNAME_OS" 2>/dev/null || true
fi

# Isolated Node 24 LTS runtime (system /usr/bin/node is left untouched).
chmod +x "$SCRIPT_DIR/install-node-runtime.sh"
bash "$SCRIPT_DIR/install-node-runtime.sh"
export PATH="/opt/node-v24/bin:$PATH"

# Swap 2G jika RAM < 3G dan belum ada swap
RAM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [[ "$RAM_MB" -lt 3000 ]] && ! swapon --show | grep -q .; then
  if [[ ! -f /swapfile ]]; then
    echo "  Creating 2G swap (RAM=${RAM_MB}M)..."
    fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile || true
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# App user
if ! id "$APP_USER" &>/dev/null; then
  useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi
mkdir -p "$APP_DIR/data/files" "$APP_DIR/data/thumbs" "$APP_DIR/data/staging" "$APP_DIR/backups"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

# UFW: SSH only (whitelist laptop if known)
ufw --force reset >/dev/null 2>&1 || true
ufw default deny incoming
ufw default allow outgoing
if [[ -n "$LAPTOP_IP" ]]; then
  ufw allow from "$LAPTOP_IP" to any port 22 proto tcp comment 'laptop-whitelist'
fi
ufw limit 22/tcp comment 'SSH rate limit'
ufw --force enable
ufw status verbose || true

# SSH hardening light (keep password temporarily if key fails; Key preferred)
if [[ -f /etc/ssh/sshd_config ]]; then
  sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
  sed -i 's/^#\?PubkeyAuthentication.*/PubkeyAuthentication yes/' /etc/ssh/sshd_config
  sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config || true
  # If password-only bootstrap still needed, don't lock out:
  if ! grep -q '^\s*PermitRootLogin' /etc/ssh/sshd_config; then
    echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config
  fi
  systemctl reload ssh || systemctl reload sshd || true
fi

# cloudflared binary
if ! command -v cloudflared >/dev/null 2>&1; then
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) CF_DEB="cloudflared-linux-amd64.deb" ;;
    aarch64|arm64) CF_DEB="cloudflared-linux-arm64.deb" ;;
    *) echo "Unsupported arch: $ARCH"; exit 1 ;;
  esac
  curl -fsSL -o /tmp/cloudflared.deb \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/${CF_DEB}"
  dpkg -i /tmp/cloudflared.deb
  rm -f /tmp/cloudflared.deb
fi

echo "=== Bootstrap done ==="
echo "  node=$(node -v) npm=$(npm -v) cloudflared=$(cloudflared --version 2>/dev/null | head -1)"
free -h | head -2
df -h /
