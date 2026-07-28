#!/usr/bin/env bash
set -euo pipefail
umask 022

# Isolated, checksum-verified Node LTS runtime for brankas.service.
NODE_VERSION="${NODE_VERSION:-24.18.0}"
INSTALL_DIR="/opt/node-v${NODE_VERSION}"
ACTIVE_LINK="/opt/node-v24"

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "ERROR: run install-node-runtime.sh as root" >&2
  exit 1
fi
if ! [[ "$NODE_VERSION" =~ ^24\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: NODE_VERSION must be a Node 24 release" >&2
  exit 2
fi

case "$(uname -m)" in
  x86_64|amd64) NODE_ARCH="x64" ;;
  aarch64|arm64) NODE_ARCH="arm64" ;;
  *) echo "ERROR: unsupported architecture: $(uname -m)" >&2; exit 2 ;;
esac

ARCHIVE="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
BASE_URL="https://nodejs.org/dist/v${NODE_VERSION}"
TMP_DIR="$(mktemp -d /tmp/brankas-node.XXXXXX)"
trap 'rm -rf -- "$TMP_DIR"' EXIT

if [[ ! -x "$INSTALL_DIR/bin/node" ]]; then
  echo "Installing Node v${NODE_VERSION} (${NODE_ARCH})..."
  curl --fail --silent --show-error --location --retry 3 \
    --output "$TMP_DIR/$ARCHIVE" "$BASE_URL/$ARCHIVE"
  curl --fail --silent --show-error --location --retry 3 \
    --output "$TMP_DIR/SHASUMS256.txt" "$BASE_URL/SHASUMS256.txt"
  (
    cd "$TMP_DIR"
    grep -F "  $ARCHIVE" SHASUMS256.txt > SHASUMS256.selected
    [[ "$(wc -l < SHASUMS256.selected)" -eq 1 ]]
    sha256sum -c SHASUMS256.selected
    tar -xJf "$ARCHIVE"
  )
  mv "$TMP_DIR/node-v${NODE_VERSION}-linux-${NODE_ARCH}" "$INSTALL_DIR"
  chown -R root:root "$INSTALL_DIR"
fi

ln -sfn "$INSTALL_DIR" /opt/.node-v24.new
mv -Tf /opt/.node-v24.new "$ACTIVE_LINK"

"$ACTIVE_LINK/bin/node" --version
"$ACTIVE_LINK/bin/npm" --version
