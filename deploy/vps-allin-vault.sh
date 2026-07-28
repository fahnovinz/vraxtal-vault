#!/usr/bin/env bash
# Prioritize the complete Vault upload path without overwriting tunnel routes.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/brankas}"
VAULT_UNIT="${VAULT_UNIT:-brankas.service}"
TUNNEL_UNIT="${TUNNEL_UNIT:-cloudflared-inz.service}"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Run as root: sudo bash $APP_DIR/deploy/vps-allin-vault.sh" >&2
  exit 1
fi

install_dropin() {
  local source_file="$1"
  local unit="$2"
  local target_name="$3"
  local target_dir="/etc/systemd/system/${unit}.d"
  [[ -f "$source_file" ]] || { echo "Missing $source_file" >&2; exit 1; }
  install -d -m 0755 "$target_dir"
  install -m 0644 "$source_file" "$target_dir/$target_name"
}

echo "=== VRAXTAL VAULT upload-path priority ==="
echo "Preserving /etc/cloudflared/config.yml and every existing ingress route."

install_dropin "$APP_DIR/deploy/vault-priority.conf" "$VAULT_UNIT" "vault-priority.conf"
install_dropin "$APP_DIR/deploy/cloudflared-priority.conf" "$TUNNEL_UNIT" "priority.conf"
install_dropin "$APP_DIR/deploy/cloudflared-hardening.conf" "$TUNNEL_UNIT" "hardening.conf"

systemctl daemon-reload
systemctl restart "$VAULT_UNIT"
systemctl restart "$TUNNEL_UNIT"

for _ in {1..15}; do
  if curl -fsS --max-time 3 http://127.0.0.1:3002/api/ping >/dev/null; then
    break
  fi
  sleep 1
done
curl -fsS --max-time 5 http://127.0.0.1:3002/api/ping >/dev/null

echo ""
echo "Vault:  $(systemctl is-active "$VAULT_UNIT")"
echo "Tunnel: $(systemctl is-active "$TUNNEL_UNIT")"
echo ""
systemctl show "$VAULT_UNIT" \
  -p CPUWeight -p IOWeight -p MemoryHigh -p MemoryMax -p MemorySwapMax \
  -p TasksMax -p LimitNOFILE -p Nice -p OOMScoreAdjust --no-pager
systemctl show "$TUNNEL_UNIT" \
  -p CPUWeight -p IOWeight -p MemoryHigh -p MemoryMax \
  -p LimitNOFILE -p Nice -p OOMScoreAdjust --no-pager
echo "=== Priority applied; tunnel routing was not modified ==="