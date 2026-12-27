#!/bin/bash
# Entry point for the macOS release ZIP. No administrator access needed.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CODEX_HOME ALLOW_UNTESTED_SOURCE NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_V8_COVERAGE
cd "$(dirname "$0")"
export SRC_APP="/Applications/ChatGPT.app"
export USER_DATA_DIR="$HOME/Library/Application Support/CodexPP"
export DEST_APP="$HOME/Applications/Codex++.app"
export BUNDLE_ID=com.local.codexpp
source install/mac/install.sh
source install/mac/quick.sh
quick_install "$@"
