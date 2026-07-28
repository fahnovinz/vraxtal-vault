#!/usr/bin/env bash
# F3 emergency path: clear login/TOTP rate-limit lockouts without restarting the app.
# Run on VPS as root: bash /opt/brankas/deploy/clear-auth-lockout.sh
# Optional: bash clear-auth-lockout.sh 1.2.3.4   # also clear that client IP bucket
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/brankas}"
DB="${APP_DIR}/data/brankas.db"
IP_FILTER="${1:-}"

if [[ ! -f "$DB" ]]; then
  echo "ERROR: DB not found: $DB" >&2
  exit 1
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "ERROR: sqlite3 CLI not installed" >&2
  exit 1
fi

echo "[$(date -Iseconds)] Clearing auth lockouts in $DB"

# Always clear global buckets (the self-DoS surface)
sqlite3 "$DB" "DELETE FROM rate_limits WHERE key IN ('login:global','totp:global');"

if [[ -n "$IP_FILTER" ]]; then
  # Escape single quotes for SQL
  SAFE_IP="${IP_FILTER//\'/\'\'}"
  sqlite3 "$DB" "DELETE FROM rate_limits WHERE key IN ('login:${SAFE_IP}','totp:${SAFE_IP}');"
  echo "  cleared global + IP buckets for: $IP_FILTER"
else
  # Clear ALL login/totp keys (keeps media rate buckets intact)
  sqlite3 "$DB" "DELETE FROM rate_limits WHERE key LIKE 'login:%' OR key LIKE 'totp:%';"
  echo "  cleared all login:* and totp:* buckets"
fi

echo "  remaining rate_limits rows: $(sqlite3 "$DB" 'SELECT COUNT(*) FROM rate_limits;')"
echo "Done. Try login again at https://vault.vraxtal.site"
