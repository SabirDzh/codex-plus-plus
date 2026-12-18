# Codex++ на Windows 10 и 11 — проверка сборки 26.1215

Проверено 19 декабря 2026 года. Ноутбук, с которого велась работа, работает на macOS 27.3;
Windows-виртуальной машины на нём нет. Поэтому проверка **не является запуском
GUI на настоящей Windows 10 или 11**. Это статическая проверка официального
установочного пакета, воспроизводимая сборка изменённой копии и тесты
совместимости платформы.

## Две сборки 26.1215, которые сейчас отдаёт Microsoft

Официальный x64 MSIX (ссылка из [документации OpenAI](https://learn.chatgpt.com/docs/enterprise/windows-deployment)):

- URL: <https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix>
- 19 декабря около 00:54 МСК скачалась сборка пакета `26.1215.2850.0` (внутри
  `26.1215.22330`), SHA-256 файла
  `c784cd8f3c195f21e593a54f6b918727a4b257af7b148655e08d5ada595d0bf4`;
  `app.asar` — `636b51878dab139640cfa0ec43fec228f7db9db53ced572a3db8e188374afee0`,
  `webview.asar` — `dc3edfb8de9da4f54f991f4b43f0a0fbb8e1b7eae78510e5c68de36f1269d4ce`.
- Через несколько минут каталог Microsoft Store обновился до пакета
  `26.1215.4371.0` (внутри та же версия приложения, что и у свежей macOS-сборки,
  `26.1215.40051`), 815.5 МБ, SHA-256 MSIX
  `90debbc9d13811b8813f37374d429a896acaaaed5791050fb784a2a6c19f42ce`;
  `app.asar` — `51cab95d3b1654037425ff5e08daf706f14d0dfe9504f4f29581020720ae9615`,
  `webview.asar` — `e0f9cef95e44df62ee91c41cfe5b78b6fbd17ba1945da8918bcb6ea2b2276db9`.
  Публичная ссылка OpenAI на этот момент всё ещё отдавала предыдущую сборку,
  поэтому вторая получена штатным каналом Windows Update (FE3) с проверкой
  SHA-256 из его ответа.
- `AppxManifest.xml` обеих сборок: `OpenAI.Codex`, `ProcessorArchitecture="x64"`.
  `TargetDeviceFamily`: `Windows.Desktop`, `MinVersion="10.0.19041.0"`,
  `MaxVersionTested="10.0.26100.0"`.

`MaxVersionTested` — не верхняя граница поддержки: Windows 11 использует
семейство `Windows.Desktop` с той же версией 10.0. Таким образом пакет
заявляет Windows 10 2004 (build 19041) и новее, включая Windows 11.
Windows 10 старше 19041 (включая 1809/1909) этот пакет не устанавливает.
[Документация OpenAI по Windows](https://learn.chatgpt.com/docs/windows/windows-app)
рекомендует Windows 11 и называет свежую Windows 10 поддержкой best effort.

## Что изменено для Windows

- `patch/owl.mjs` теперь понимает обе платформы и хэширует четыре
  поддерживаемых сборки: macOS 26.1209/26.1215 и Windows 26.1215
  (внутренние версии `26.1215.22330` и `26.1215.40051`). На Windows он
  патчит оба архива (`app.asar` и `webview.asar`) и проверяет их точные SHA-256.
- `patch/windows-integrity.mjs` обновляет обе записи `ELECTRONASAR` в
  `ChatGPT.exe` — для `resources/app.asar` и `resources/webview.asar`.
- `install/windows/install.ps1` для двухархивной сборки вызывает новый установщик
  `owl.mjs`, а для старых одноархивных сборок оставляет прежний путь. Перед
  копированием он запускает проверку установленного клиента (`-CheckClient`
  использует тот же код) и останавливается, если Windows или манифест не подходят.
- `install/windows/client.cjs` читает настоящий манифест установленного
  пакета, а не жёстко заданный номер сборки. Он различает Windows 10/11 по
  версии ОС и возвращает понятные коды (`os-too-old`, `package-missing`,
  `unsupported-os`, `ambiguous-app-id` и т. д.).
- Адаптированы якоря `owl-host.mjs` и `owl-renderer.mjs` под изменившийся
  в 26.1215 код. Меню профиля, Providers, active-thread, Settings и диалог
  провайдеров патчатся; старый заголовочный переключатель аккаунта в
  26.1215 не ставится (в новой версии тулбар переделан на слоты).

На клонах обоих официальных x64-пакетов успешно выполнены все синтаксические
и архивные проверки:

```
app.asar header digest and executable integrity OK
webview.asar header digest and executable integrity OK
Windows 26.1215.22330 host, profile menu, Providers and thread controls OK
Windows 26.1215.40051 host, profile menu, Providers and thread controls OK
```

Проверить это на своей копии после установки:

```powershell
# только чтение, ничего не устанавливает и не меняет официальное приложение
.\install\windows\install.ps1 -CheckClient

# установка Codex++ рядом с официальным приложением
powershell -ExecutionPolicy Bypass -File install\windows\install.ps1

# после установки: заголовки архивов, PE integrity, маркеры патчей
$pkg = Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
node patch\verify-owl-windows.mjs (Join-Path $pkg.InstallLocation 'app') "$env:LOCALAPPDATA\Programs\CodexPP"
```

`-OpenClient` запускает нетронутый официальный ChatGPT для Windows. Без
аргументов `install.ps1` по-прежнему выполняет установку Codex++; эти два
режима не смешиваются.

## Автоматические проверки

На macOS прошли:

```text
node --test tools/test-stock-windows-client.cjs   — 36/36 с PowerShell 7.7.1 (без него 35 pass, 1 skip)
node tools/test-windows-integrity.mjs             — PASS
node tools/test-windows-long-paths.mjs            — PASS
PowerShell Parser::ParseFile для install/windows/*.ps1 — OK
```

Синтетические регистрации покрывают Windows 10 build 19045, Windows 11
build 22631 и 26100. Тест PowerShell-инвентаризации был запущен через
переносимый PowerShell 7.7.1 на macOS с синтетическими Appx/Start-командами;
это проверка сериализации и разбора, а не настоящий Windows Store.

## Что не проверено

- GUI-запуск на настоящей Windows 10/11 и вход через Windows-клиент.
- Authenticode-подпись установленного MSIX средствами Windows не проверялась;
  для второй сборки проверен SHA-256 из ответа Windows Update, а личность и
  версия сверены по вложенному `AppxManifest.xml`.
- `-CheckClient`/`-OpenClient` против реального зарегистрированного Store-пакета.
- Обещанное в интерфейсе переключение заголовка чата в Windows 26.1215:
  пункт в меню профиля и `owl.cjs` есть, но старый селектор заголовка в новой
  слот-системе не установлен.
- Установка MSIX и права администратора. Установщик, как и раньше, не меняет
  системные политики и не запускает UAC.
