#!/bin/bash
# Official-client compatibility path; never loads the legacy installer or a profile.
# Separate wrappers let the tests substitute isolated OS operations after sourcing
# this file. The production commands are intentionally absolute, not PATH overrides.
client_error() { printf 'error: %s\n' "$*" >&2; return 1; }
client_plist() { /usr/bin/plutil -extract "$2" raw -o - -- "$1" 2>/dev/null; }
client_verify() {
  local req='anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and (identifier "com.openai.codex" or identifier "com.openai.chat")'
  /usr/bin/codesign --verify --all-architectures --deep --strict "-R=$req" "$1"
}
client_native_arch() {
  if [[ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" == 1 ]]; then
    printf '%s\n' arm64
  else
    /usr/bin/uname -m
  fi
}
client_has_arch() { /usr/bin/codesign -d --arch "$2" "$1" >/dev/null 2>&1; }
client_os_version() { /usr/bin/sw_vers -productVersion; }
client_open() { /usr/bin/open "$1"; }

# If two distinct installs exist, do not silently select the wrong one.
# Resolving to the physical directory also deduplicates aliases made with ln -s.
client_select() {
  local p resolved first=
  for p in "$@"; do
    [[ -d "$p" ]] || continue
    [[ "$p" == /* && "$p" == *.app && "$p" != *$'\n'* && "$p" != *$'\r'* ]] ||
      { client_error 'expected an absolute .app directory path'; return 1; }
    resolved="$(cd -P -- "$p" && pwd -P)" || return 1
    [[ "$resolved" == *.app && "$resolved" != *$'\n'* && "$resolved" != *$'\r'* ]] ||
      { client_error 'source does not resolve to an .app directory'; return 1; }
    if [[ -n "$first" && "$first" != "$resolved" ]]; then
      client_error 'multiple desktop apps found; specify one absolute .app path'
      return 1
    fi
    first="$resolved"
  done
  [[ -n "$first" ]] || { client_error 'desktop app not found; supply the path to the official ChatGPT or Codex app'; return 1; }
  printf '%s\n' "$first"
}

client_version_at_least() {
  /usr/bin/awk -v v="$1" -v m="$2" 'BEGIN {
    n=split(v,a,/\./); k=split(m,b,/\./);
    for (i=1; i<=n || i<=k; i++) {
      if ((a[i]+0) > (b[i]+0)) exit 0;
      if ((a[i]+0) < (b[i]+0)) exit 1;
    }
    exit 0
  }'
}

client_main() {
  local mode=${1:-} app p id v b exe host arch min archmin minimum
  case "$mode" in check-client|open-client) ;; *) client_error 'expected check-client or open-client'; return 2 ;; esac
  shift
  [[ $# -le 1 ]] || { client_error 'usage: install.sh {check-client|open-client} [absolute .app path]'; return 2; }
  if [[ $# -eq 1 ]]; then
    app="$(client_select "$1")" || return 1
  else
    app="$(client_select "/Applications/ChatGPT.app" "$HOME/Applications/ChatGPT.app" "/Applications/Codex.app" "$HOME/Applications/Codex.app")" || return 1
  fi
  p="$app/Contents/Info.plist"
  [[ -f "$p" ]] || { client_error 'missing Contents/Info.plist'; return 1; }
  id="$(client_plist "$p" CFBundleIdentifier)" || { client_error 'missing bundle identifier'; return 1; }
  case "$id" in com.openai.codex|com.openai.chat) ;; *) client_error 'not the official ChatGPT or Codex bundle identifier'; return 1 ;; esac
  # The plist alone is not proof of identity. Check the Apple trust chain, team,
  # signed identifier and nested code before using any metadata to open the app.
  client_verify "$app" || { client_error 'could not verify the original OpenAI signature; application was not opened'; return 1; }
  [[ "$(client_plist "$p" CFBundlePackageType)" == APPL ]] || { client_error 'bundle is not an application'; return 1; }
  v="$(client_plist "$p" CFBundleShortVersionString)" && [[ -n "$v" ]] || { client_error 'missing app version'; return 1; }
  b="$(client_plist "$p" CFBundleVersion)" && [[ -n "$b" ]] || { client_error 'missing app build'; return 1; }
  exe="$(client_plist "$p" CFBundleExecutable)" && [[ -n "$exe" && "$exe" != */* && -f "$app/Contents/MacOS/$exe" && -x "$app/Contents/MacOS/$exe" ]] ||
    { client_error 'missing bundle executable'; return 1; }
  arch="$(client_native_arch)" || return 1
  case "$arch" in arm64|x86_64) ;; *) client_error "unrecognized Mac CPU: $arch"; return 1 ;; esac
  client_has_arch "$app" "$arch" || { client_error "no native $arch slice (emulated launches are not checked)"; return 1; }
  host="$(client_os_version)" && [[ "$host" =~ ^[0-9]+(\.[0-9]+)*$ ]] || { client_error 'could not read macOS version'; return 1; }
  min="$(client_plist "$p" LSMinimumSystemVersion)" || min=
  archmin="$(client_plist "$p" "LSMinimumSystemVersionByArchitecture.$arch")" || archmin=
  for minimum in "$min" "$archmin"; do
    [[ -n "$minimum" ]] || continue
    [[ "$minimum" =~ ^[0-9]+(\.[0-9]+)*$ ]] || { client_error 'invalid minimum macOS version in bundle'; return 1; }
    client_version_at_least "$host" "$minimum" || { client_error "requires macOS $minimum or later; this Mac runs $host"; return 1; }
  done
  printf 'Official client: %s\nBundle: %s\nVersion: %s (build %s)\nHost: macOS %s, %s\n' "$app" "$id" "$v" "$b" "$host" "$arch"
  printf '%s\n' 'Original OpenAI signature and native architecture verified. Codex++ features inside this app are not verified or installed.'
  if [[ "$mode" == open-client ]]; then
    client_open "$app" || { client_error 'Launch Services did not accept the request'; return 1; }
    printf '%s\n' 'Launch Services accepted the request for the official app.'
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  client_main "$@"
fi
