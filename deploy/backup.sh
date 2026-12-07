#!/usr/bin/env bash
# Daily backup: SQLite DB + files + secrets (OPS-01 / OPS-02)
# Cron example: 0 2 * * * /opt/brankas/deploy/backup.sh >> /var/log/brankas-backup.log 2>&1
set -euo pipefail
umask 027

APP_DIR="${APP_DIR:-/opt/brankas}"
DATA_DIR="${APP_DIR}/data"
BACKUP_ROOT="${BACKUP_ROOT:-/opt/brankas/backups}"
# Full encrypted archives are about as large as data/files.
# F4: keep 2 successful generations (was 1) so a bad backup cannot wipe the only copy.
# Still on the same VPS disk — pair with occasional off-site copy (see BACKUP.md).
# Override: KEEP_COUNT=1 bash backup.sh  if free disk is tight (~4G per generation).
KEEP_COUNT="${KEEP_COUNT:-2}"
STAMP="$(date +%Y%m%d_%H%M%S)"
DEST="${BACKUP_ROOT}/${STAMP}"

if ! [[ "$KEEP_COUNT" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: KEEP_COUNT must be a positive integer" >&2
  exit 2
fi

mkdir -p "$BACKUP_ROOT"
chown root:brankas "$BACKUP_ROOT"
chmod 750 "$BACKUP_ROOT"

# Never let cron/manual runs overlap and produce two multi-GB archives.
exec 9>"$BACKUP_ROOT/.backup.lock"
if ! flock -n 9; then
  echo "[$(date -Iseconds)] Backup skipped: another run is active" >&2
  exit 1
fi

for REQUIRED in "$DATA_DIR/brankas.db" "$DATA_DIR/secrets.json" "$DATA_DIR/files"; do
  if [[ ! -e "$REQUIRED" ]]; then
    echo "ERROR: required backup source missing: $REQUIRED" >&2
    exit 1
  fi
done

# Encrypted files are effectively incompressible. Require room for a full
# second copy plus 512 MiB so a backup can never fill the live filesystem.
SOURCE_BYTES="$(du -sb "$DATA_DIR/files" | awk '{print $1}')"
if [[ -f "$DATA_DIR/accounts/registry.db" ]]; then
  ACCOUNT_BYTES="$(du -sb "$DATA_DIR/accounts" | awk '{print $1}')"
  SOURCE_BYTES=$((SOURCE_BYTES + ACCOUNT_BYTES))
fi
AVAILABLE_BYTES="$(df -B1 --output=avail "$BACKUP_ROOT" | awk 'NR==2 {print $1}')"
RESERVE_BYTES=$((512 * 1024 * 1024))
if ! [[ "$SOURCE_BYTES" =~ ^[0-9]+$ && "$AVAILABLE_BYTES" =~ ^[0-9]+$ ]] ||
   (( AVAILABLE_BYTES < SOURCE_BYTES + RESERVE_BYTES )); then
  echo "ERROR: insufficient disk headroom for full backup" >&2
  echo "  source_bytes=$SOURCE_BYTES available_bytes=$AVAILABLE_BYTES reserve_bytes=$RESERVE_BYTES" >&2
  exit 1
fi

mkdir -p "$DEST"
chown root:brankas "$DEST"
chmod 750 "$DEST"

echo "[$(date -Iseconds)] Backup start → $DEST"
FAIL=0

# An online SQLite DB must use the atomic backup API; copying DB/WAL separately
# can produce an internally inconsistent restore point.
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "  ERROR: sqlite3 is required for a safe online backup" >&2
  FAIL=1
elif sqlite3 "$DATA_DIR/brankas.db" ".timeout 10000" ".backup '${DEST}/brankas.db'"; then
  echo "  DB backup OK"
else
  echo "  ERROR: SQLite backup failed" >&2
  FAIL=1
fi

# OPS-02: SQLite integrity check on backup copy
if command -v sqlite3 >/dev/null 2>&1 && [[ -f "$DEST/brankas.db" ]]; then
  ICHK="$(sqlite3 "$DEST/brankas.db" "PRAGMA integrity_check;" 2>/dev/null || echo fail)"
  echo "  integrity_check: $ICHK"
  if [[ "$ICHK" != "ok" ]]; then
    echo "  ERROR: SQLite integrity_check failed"
    FAIL=1
  fi
fi

# Secrets (critical — store backups encrypted offsite)
if cp "$DATA_DIR/secrets.json" "$DEST/secrets.json"; then
  chmod 640 "$DEST/secrets.json"
  echo "  secrets.json copied (encrypt offsite!)"
else
  echo "  ERROR: secrets.json copy failed" >&2
  FAIL=1
fi

# Archive exactly the immutable payloads selected by the SQLite snapshot.
# A concurrent purge can make one disappear. Fail that generation instead of
# claiming an incomplete restore point is good.
backup_files() {
  local source="$1" dest="$2" targets filename invalid
  local query="SELECT filename FROM files"
  if [[ "$(sqlite3 "$dest/brankas.db" "SELECT count(*) FROM sqlite_master WHERE name='file_versions' AND type='table'")" == 1 ]]; then
    query+=" UNION SELECT stored_filename FROM file_versions"
  fi
  invalid="$(sqlite3 -batch -noheader "$dest/brankas.db" \
    "SELECT count(*) FROM ($query) WHERE filename IS NULL OR filename = '' OR filename GLOB '*[^A-Za-z0-9_.-]*';")" || return 1
  [[ "$invalid" == 0 ]] || return 1
  targets="$(sqlite3 -batch -noheader "$dest/brankas.db" "$query;")" || return 1
  {
    printf 'files\0'
    if [[ -n "$targets" ]]; then
      while IFS= read -r filename; do
        if ! [[ "$filename" =~ ^[A-Za-z0-9_-][A-Za-z0-9_.-]*$ && "$filename" != *..* &&
          -f "$source/files/$filename" && ! -L "$source/files/$filename" ]]; then
          echo '  ERROR: snapshot references a missing or invalid payload' >&2
          return 1
        fi
        printf 'files/%s\0' "$filename"
      done <<< "$targets"
    fi
  } | tar -C "$source" --no-recursion --null -T - -I 'gzip -1' -cf "$dest/files.tar.gz"
}

if [[ -s "$DEST/brankas.db" ]] && backup_files "$DATA_DIR" "$DEST"; then
  echo "  files.tar.gz OK"
else
  echo "  ERROR: files.tar.gz creation failed"
  FAIL=1
fi
if [[ "${INCLUDE_THUMBS:-0}" == "1" ]] && [[ -d "$DATA_DIR/thumbs" ]]; then
  if tar -C "$DATA_DIR" -I 'gzip -1' -cf "$DEST/thumbs.tar.gz" thumbs; then
    echo "  thumbs.tar.gz OK (INCLUDE_THUMBS=1)"
  else
    echo "  ERROR: thumbs.tar.gz creation failed"
    FAIL=1
  fi
fi

backup_accounts() {
  local source="$DATA_DIR/accounts" dest="$DEST/accounts" ids id dir
  [[ -f "$source/registry.db" ]] || return 0
  mkdir -p "$dest" || return 1
  sqlite3 "$source/registry.db" '.timeout 10000' ".backup '$dest/registry.db'" || return 1
  [[ "$(sqlite3 "$dest/registry.db" 'PRAGMA integrity_check;')" == ok ]] || return 1
  ids="$(sqlite3 "$dest/registry.db" 'SELECT id FROM accounts ORDER BY id;')" || return 1
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    [[ "$id" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
    dir="$source/$id"
    mkdir "$dest/$id" || return 1
    cp "$dir/secrets.json" "$dest/$id/secrets.json" || return 1
    # An account never opened has credentials but its drive DB is not initialized yet.
    if [[ -f "$dir/brankas.db" ]]; then
      sqlite3 "$dir/brankas.db" '.timeout 10000' ".backup '$dest/$id/brankas.db'" || return 1
      [[ "$(sqlite3 "$dest/$id/brankas.db" 'PRAGMA integrity_check;')" == ok ]] || return 1
    fi
    if [[ -f "$dest/$id/brankas.db" ]]; then
      backup_files "$dir" "$dest/$id" || return 1
      tar -tzf "$dest/$id/files.tar.gz" >/dev/null || return 1
    fi
  done <<< "$ids"
}

if ! backup_accounts; then
  echo '  ERROR: account drive backup failed' >&2
  FAIL=1
fi

# OPS-02: checksums + tar extract smoke test
if [[ -s "$DEST/brankas.db" && -s "$DEST/secrets.json" && -s "$DEST/files.tar.gz" ]]; then
  if (
    cd "$DEST"
    sha256sum brankas.db secrets.json files.tar.gz > SHA256SUMS
    if [[ -d accounts ]]; then
      find accounts -type f -print0 | sort -z | xargs -0 -r sha256sum >> SHA256SUMS
    fi
    sha256sum -c SHA256SUMS >/dev/null
  ); then
    echo "  SHA256SUMS written and verified"
  else
    echo "  ERROR: checksum generation/verification failed" >&2
    FAIL=1
  fi
else
  echo "  ERROR: one or more required backup artifacts are missing/empty" >&2
  FAIL=1
fi
if [[ -f "$DEST/files.tar.gz" ]]; then
  if tar -tzf "$DEST/files.tar.gz" >/dev/null 2>&1; then
    echo "  files.tar.gz extract-list OK"
  else
    echo "  ERROR: files.tar.gz is not a valid tarball"
    FAIL=1
  fi
fi

# Manifest
cat > "$DEST/MANIFEST.txt" <<EOF
timestamp=$STAMP
host=$(hostname)
app=$APP_DIR
keep_count=$KEEP_COUNT
integrity_ok=$([ "$FAIL" -eq 0 ] && echo yes || echo no)
note=Keep secrets.json offline encrypted. Thumbs can be regenerated.
EOF

chown -R root:brankas "$DEST"
find "$DEST" -type d -exec chmod 750 {} +
find "$DEST" -type f -exec chmod 640 {} +

if [[ "$FAIL" -ne 0 ]]; then
  echo "[$(date -Iseconds)] Backup COMPLETED WITH ERRORS → $DEST"
  ls -lah "$DEST" || true
  exit 1
fi

# Prune only completed, timestamp-named backups after this backup is verified.
# Explicitly failed backups stay visible for diagnosis and never displace a
# known-good backup. Legacy manifests without integrity_ok count as completed.
mapfile -t BACKUPS < <(
  while IFS= read -r OLD_NAME; do
    if ! grep -qx 'integrity_ok=no' "$BACKUP_ROOT/$OLD_NAME/MANIFEST.txt" 2>/dev/null; then
      printf '%s\n' "$OLD_NAME"
    fi
  done < <(
    find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d \
      -name '20??????_??????' -printf '%T@ %f\n' | sort -nr | awk '{print $2}'
  )
)
BACKUP_ROOT_REAL="$(realpath -m "$BACKUP_ROOT")"
for OLD_NAME in "${BACKUPS[@]:$KEEP_COUNT}"; do
  OLD_REAL="$(realpath -m "$BACKUP_ROOT/$OLD_NAME")"
  if [[ "$(dirname "$OLD_REAL")" != "$BACKUP_ROOT_REAL" ]] ||
     ! [[ "$(basename "$OLD_REAL")" =~ ^[0-9]{8}_[0-9]{6}$ ]]; then
    echo "  ERROR: refusing unsafe prune target: $OLD_REAL" >&2
    exit 1
  fi
  rm -rf -- "$OLD_REAL"
  echo "  pruned old backup: $OLD_NAME"
done

echo "[$(date -Iseconds)] Backup done: $DEST"
ls -lah "$DEST" || true
