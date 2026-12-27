#!/bin/bash
# Produce the same three files for a manual GitHub release. Does not publish.
set -euo pipefail
tag="${1:?Example: v1.0.0}"
out="${2:?Absolute output directory}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$out" == /* ]] || exit 1
mkdir -p "$out"
for asset in CodexPP-macOS.zip install.sh SHA256SUMS; do
  [[ ! -e "$out/$asset" && ! -L "$out/$asset" ]] || { echo "Existing release file $asset" >&2; exit 1; }
done
cd "$(dirname "$0")/.."
bash tools/package-mac-friend.sh "$out/CodexPP-macOS.zip"
digest="$(shasum -a 256 "$out/CodexPP-macOS.zip" | awk '{print $1}')"
sed -e "s/@VERSION@/$tag/g" -e "s/@DIGEST@/$digest/g" install/mac/download-release.sh > "$out/install.sh"
chmod +x "$out/install.sh"
bash -n "$out/install.sh"
(cd "$out" && shasum -a 256 CodexPP-macOS.zip install.sh > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
