# Release installer. Loaded by Install.command after install.sh.
OFFICIAL_DMG_URL='https://persistent.oaistatic.com/codex-app-prod/ChatGPT.dmg'
OFFICIAL_DMG_SHA='722f35977017f7bfb339f1ccc6e4232068c8851b0e86b27192413b470d4f73b8'
RELEASE_PAGE='https://github.com/SabirDzh/codex-plus-plus/releases/latest'
quick_stage=
quick_mount=

quick_cleanup() {
  if [[ -n "$quick_mount" ]]; then
    hdiutil detach "$quick_mount" -quiet || {
      echo "Не удалось отключить образ. Извлеките его в Finder. Папка сохранена в $quick_stage" >&2
      return
    }
    quick_mount=
  fi
  if [[ -n "$quick_stage" ]]; then rm -rf "$quick_stage"; fi
}

quick_supported() {
  local plist="$1/Contents/Info.plist" v b
  [[ -f "$plist" && -f "$1/Contents/Resources/webview.asar" ]] || return 1
  v="$(plutil -extract CFBundleShortVersionString raw "$plist" 2>/dev/null)" || return 1
  b="$(plutil -extract CFBundleVersion raw "$plist" 2>/dev/null)" || return 1
  case "$v/$b" in
    26.1209.41427/40556|26.1218.51550/48034) return 0 ;;
    *) return 1 ;;
  esac
}

quick_download() {
  local image="$quick_stage/ChatGPT.dmg" mount="$quick_stage/source"
  info "Загружаю официальный образ ChatGPT от OpenAI (около 576 МБ)…"
  curl -q --proto '=https' --proto-redir '=https' --fail --location --retry 2 --connect-timeout 20 \
    --progress-bar --output "$image" "$OFFICIAL_DMG_URL" || die "Не удалось загрузить образ. Проверьте подключение."
  info "Проверяю образ…"
  [[ "$(shasum -a 256 "$image" | awk '{print $1}')" == "$OFFICIAL_DMG_SHA" ]] ||
    die "Контрольная сумма образа изменилась. Установка остановлена. Проверьте обновления $RELEASE_PAGE"
  mkdir "$mount"
  hdiutil attach -quiet -readonly -nobrowse -mountpoint "$mount" "$image" ||
    die "Не удалось открыть проверенный образ ChatGPT."
  quick_mount="$mount"
  SRC_APP="$mount/ChatGPT.app"
  quick_supported "$SRC_APP" || die "Образ не содержит совместимого ChatGPT."
}

quick_launch() {
  local app="$1"
  [[ ! -L "$app" && "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" == com.local.codexpp &&
     -x "$app/Contents/MacOS/Codex++" && -f "$app/Contents/Resources/hub/paused-turns.cjs" ]] ||
    die "Существующее приложение не заменено. Проверьте $app"
  codesign --verify --deep --strict "$app" || die "Не удалось проверить целостность Codex++."
  info "Готово. Приложение находится в $app"
  if [[ "$quick_open" == 1 ]]; then /usr/bin/open "$app"; fi
}

quick_install() {
  local quick_open=1 mode=auto target="$DEST_APP" candidate real node_bin tools
  for arg in "$@"; do
    case "$arg" in
      --no-open) quick_open=0 ;;
      --offline|--download) mode="$arg" ;;
      *) die "Использование: Install.command [--no-open] [--offline | --download]" ;;
    esac
  done
  [[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] ||
    die "Нужен Mac с Apple Silicon. Запустите Терминал без Rosetta."
  [[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ]] || die "Нужна macOS 14 или новее."
  [[ "$EUID" != 0 && "$HOME" == /* && "$HOME" != / ]] || die "Запускайте установку от своего имени без sudo."
  if [[ -e "$target" || -L "$target" ]]; then
    [[ -f "$CODEXPP_HOME/.codexpp-home.json" ]] || die "Обнаружена другая установка Codex++. Данные сохранены без изменений."
    quick_launch "$target"
    return
  fi
  [[ ! -e "$USER_DATA_DIR" && ! -L "$USER_DATA_DIR" ]] ||
    die "Обнаружен существующий профиль Codex++. Он сохранён без изменений. Откройте уже установленный клиент."
  tools="$REPO_DIR/runtime"
  [[ -f "$tools/SHA256SUMS" ]] || die "Нужен архив CodexPP-macOS.zip из раздела Releases. $RELEASE_PAGE"
  info "Проверяю файлы установщика…"
  shasum -a 256 --check --quiet "$tools/SHA256SUMS" || die "Файлы установщика изменены. Загрузите архив заново."
  mkdir -p "$HOME/Applications"
  quick_stage="$(mktemp -d "$HOME/Applications/.codexpp-install.XXXXXXXX")"
  trap quick_cleanup EXIT
  trap 'exit 130' INT TERM HUP
  SRC_APP=
  if [[ "$mode" != --download ]]; then
    for candidate in "/Applications/ChatGPT.app" "$HOME/Applications/ChatGPT.app"; do
      if quick_supported "$candidate"; then SRC_APP="$candidate"; break; fi
    done
  fi
  if [[ -z "$SRC_APP" ]]; then
    [[ "$mode" != --offline ]] || die "Нет совместимого ChatGPT. Повторите без --offline для загрузки от OpenAI."
    quick_download
  fi
  info "Проверяю подписи OpenAI…"
  codesign --verify --strict -R='anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"' "$SRC_APP" ||
    die "Не удалось подтвердить подпись OpenAI."
  gate
  node_bin="$SRC_APP/Contents/Resources/cua_node/bin/node"
  codesign --verify --strict -R='anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "node"' "$node_bin" ||
    die "Неподдерживаемая среда Node.js."
  "$node_bin" -e 'const [m,n] = process.versions.node.split(".").map(Number); if (m < 22 || m === 22 && n < 12) process.exit(1)' ||
    die "Нужна более новая официальная сборка. $RELEASE_PAGE"
  DEST_APP="$quick_stage/Codex++.app"
  ENT="$quick_stage/entitlements.plist"
  info "Создаю отдельную копию Codex++…"
  copy_bundle
  real="$(plutil -extract CFBundleExecutable raw "$SRC_APP/Contents/Info.plist")"
  [[ -n "$real" && "$real" != */* ]] || die "Некорректное имя приложения."
  mv "$DEST_APP/Contents/MacOS/$real" "$DEST_APP/Contents/MacOS/Codex++-bin"
  for name in 'Codex++' codexpp-keychain codexpp-work-id; do
    cp "$tools/$name" "$DEST_APP/Contents/MacOS/$name"
    chmod 755 "$DEST_APP/Contents/MacOS/$name"
  done
  info "Устанавливаю расширения…"
  "$node_bin" "$REPO_DIR/patch/owl.mjs" "$SRC_APP" "$DEST_APP"
  copy_hub
  edit_plist
  write_entitlements
  sign_bundle
  "$node_bin" "$REPO_DIR/patch/verify-owl.mjs"
  # Publish a complete, empty home atomically. Never import ~/.codex on a first launch.
  "$node_bin" "$REPO_DIR/hub/home.cjs" "$quick_stage/profile" --empty
  mkdir -p "$HOME/Library/Application Support"
  mkdir -m 700 "$USER_DATA_DIR" || die "Профиль уже создан. Установка остановлена."
  mv "$quick_stage/profile/codex-home" "$CODEXPP_HOME"
  mv -n "$DEST_APP" "$target"
  [[ ! -e "$DEST_APP" ]] || die "Приложение уже существует. Проверьте $target"
  quick_launch "$target"
}
