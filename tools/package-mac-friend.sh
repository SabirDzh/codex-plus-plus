#!/bin/bash
set -euo pipefail
out="${1:?Specify absolute ZIP output path}"
[[ "$out" == /*.zip && ! -e "$out" ]] || { echo "Expected a new absolute ZIP path" >&2; exit 1; }
cd "$(dirname "$0")/.."
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
base="$stage/CodexPP-macOS"
mkdir -p "$base"
# Copy only project inputs. Never copy a developer's installed dependencies.
for file in Install.command LICENSE THIRD_PARTY_NOTICES.md install/mac/{install.sh,launcher.c,keychain.c,client.sh,quick.sh} \
  hub/*.{cjs,js,html,css} hub/LICENSES/*.txt hub/PROVIDER-CATALOG-LICENSE.txt hub/provider-registry.json \
  hub/package{,-lock}.json patch/package{,-lock}.json patch/compatibility.json patch/*.mjs patch/{lib,patches}/*.mjs; do
  [[ -f "$file" && ! -L "$file" ]] || { echo "Missing or linked file: $file" >&2; exit 1; }
  mkdir -p "$base/$(dirname "$file")"
  cp "$file" "$base/$file"
done
cp install/mac/friend.md "$base/README.md"
chmod +x "$base/Install.command"
(
  cd "$base"
  mkdir runtime
  for folder in hub patch; do
    npm --prefix "$folder" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links
  done
  if [[ -n "$(find . -type l -print -quit)" ]]; then echo "Unexpected symlink in release" >&2; exit 1; fi
  flags=(-O2 -Wall -Wextra -Werror -arch arm64 -mmacosx-version-min=14.0)
  libraries=(-framework Security -framework CoreFoundation)
  clang "${flags[@]}" -DCODEXPP_PORTABLE -o runtime/Codex++ install/mac/launcher.c
  clang "${flags[@]}" "${libraries[@]}" -o runtime/codexpp-keychain install/mac/keychain.c
  clang "${flags[@]}" "${libraries[@]}" -DCODEXPP_WORK_ID -o runtime/codexpp-work-id install/mac/keychain.c
  for file in runtime/*; do
    codesign --force --sign - --timestamp=none --options runtime "$file"
    codesign --verify --strict "$file"
  done
  find . -type f ! -path './runtime/SHA256SUMS' -print0 | xargs -0 shasum -a 256 | LC_ALL=C sort > runtime/SHA256SUMS
  shasum -a 256 --check --quiet runtime/SHA256SUMS
)
(cd "$stage" && /usr/bin/zip -Xqr "$out" CodexPP-macOS)
unzip -tq "$out"
shasum -a 256 "$out"
