#!/usr/bin/env bash
set -euo pipefail

# Buat master password + kunci enkripsi Brankas di VPS
# Jalankan: sudo bash deploy/setup-secrets-vps.sh

APP_DIR="/opt/brankas"
SECRETS_FILE="$APP_DIR/data/secrets.json"
# F5: must match app/server.js BCRYPT_ROUNDS
BCRYPT_ROUNDS=14

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Jalankan sebagai root: sudo bash deploy/setup-secrets-vps.sh"
  exit 1
fi

if [[ -f "$SECRETS_FILE" ]]; then
  echo ""
  echo "  PERINGATAN: secrets.json sudah ada."
  echo "  Membuat ulang akan MENGGANTI kunci enkripsi — data lama TIDAK bisa dibuka lagi"
  echo "  kecuali kamu backup secrets.json & brankas.db dulu."
  echo ""
  read -r -p "  Buat ulang? (y/N): " CONFIRM
  if [[ "${CONFIRM,,}" != "y" ]]; then
    echo "  Dibatalkan."
    exit 0
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  echo "  Node.js belum terpasang. Jalankan: sudo bash deploy/install-vps.sh"
  exit 1
fi

echo ""
echo "  Setup Master Password Brankas"
echo "  ============================="
echo ""

read -r -s -p "Master password (min 8 karakter): " APP_PASS
echo ""
read -r -s -p "Ulangi password: " APP_PASS2
echo ""

if [[ ${#APP_PASS} -lt 8 ]]; then
  echo "  Password minimal 8 karakter"
  unset APP_PASS APP_PASS2
  exit 1
fi
if [[ "$APP_PASS" != "$APP_PASS2" ]]; then
  echo "  Password tidak cocok"
  unset APP_PASS APP_PASS2
  exit 1
fi

cd "$APP_DIR"

# F6: password via stdin (not env /proc/.../environ). Non-secrets via argv.
# F5: bcrypt rounds = 14 (sync with server.js)
printf '%s' "$APP_PASS" | node -e '
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");

const outFile = process.argv[1];
const rounds = Number(process.argv[2]) || 14;

let pass = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { pass += c; });
process.stdin.on("end", () => {
  (async () => {
    if (!pass || pass.length < 8) {
      console.error("  Password minimal 8 karakter");
      process.exit(1);
    }
    if (!outFile) {
      console.error("  SECRETS_FILE path missing");
      process.exit(1);
    }
    const { wrapDataKey } = require("./key-wrap");
    const passwordHash = bcrypt.hashSync(pass, rounds);
    const sessionSecret = crypto.randomBytes(32).toString("hex");
    const dataKeyBuf = crypto.randomBytes(32);
    const wrapped = await wrapDataKey(pass, dataKeyBuf);
    // scrub password from this scope ASAP after wrap
    pass = "";
    const store = {
      passwordHash,
      sessionSecret,
      ...wrapped,
      dataKeyCreatedAt: new Date().toISOString(),
      dataKeyWrappedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    const dir = path.dirname(outFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
    console.log("  secrets.json OK (login bcrypt rounds=" + rounds + " + dataKey password-wrapped)");
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
});
' "$SECRETS_FILE" "$BCRYPT_ROUNDS"

APP_PASS=''
APP_PASS2=''
unset APP_PASS APP_PASS2

chown brankas:brankas "$SECRETS_FILE"
chmod 600 "$SECRETS_FILE"
chmod 700 "$APP_DIR/data"

systemctl restart brankas 2>/dev/null || true

echo ""
echo "  Selesai! Buka Brankas dan login dengan master password tadi."
echo "  Backup penting: $SECRETS_FILE dan $APP_DIR/data/brankas.db"
echo "  Restart: sudo systemctl restart brankas"
echo ""
