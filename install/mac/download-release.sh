#!/bin/bash
# Filled in by tools/release-mac.sh. The ZIP is verified before extraction.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
codexpp_download() (
  set -euo pipefail
  if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 || "$EUID" == 0 ]]; then
    echo "Нужен Mac с Apple Silicon. Запустите Терминал без sudo и Rosetta." >&2
    exit 1
  fi
  local archive='https://github.com/SabirDzh/codex-plus-plus/releases/download/@VERSION@/CodexPP-macOS.zip'
  local digest='@DIGEST@'
  local temp
  temp="$(mktemp -d "${TMPDIR:-/tmp}/codexpp.XXXXXXXX")"
  trap 'rm -rf "$temp"' EXIT
  cd "$temp"
  echo "Загружаю Codex++ @VERSION@…"
  curl -q --fail --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 20 \
    --progress-bar --output client.zip "$archive"
  printf '%s  client.zip\n' "$digest" | shasum -a 256 --check --strict --quiet - || {
    echo "Не прошла проверка архива Codex++. Установка отменена." >&2
    exit 1
  }
  ditto -x -k client.zip .
  /bin/bash ./CodexPP-macOS/Install.command "$@"
)
codexpp_download "$@"
