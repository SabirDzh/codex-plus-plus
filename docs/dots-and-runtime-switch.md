# Смена подписок без перезапуска и почему Dots не запускаются в Codex++

Проверено 19 декабря 2026 года на Codex++ 26.1209.41427. Официальное
ChatGPT.app к этому моменту обновилось до 26.1215.40051; установленная копия
Codex++ осталась на 26.1209 и продолжает работать отдельно.

## Короткий ответ

**Да, смена подписки без перезапуска реализуема — и для обычных чатов Codex
она уже реализована в Codex++.** Это делается не заменой `auth.json`, а
протоколом app-server:

1. `account/login/start` с `type: "chatgptAuthTokens"` и токенами выбранного
   аккаунта;
2. движок переключает вход в памяти и отвечает `account/updated`;
3. при 401 движок сам просит клиент обновить токен через
   `account/chatgptAuthTokens/refresh`; у Codex++ этот ответ уже пропатчен;
4. `account/logout` в таком режиме очищает только память и не удаляет файлы.

Проверка в одном процессе `codex app-server` с временным `CODEX_HOME` прошла
так: A → `account/read` → B → `account/read` → A → `account/read`. PID
процесса не менялся, все три чтения вернули нужный аккаунт и план `plus`.
Рабочий `auth.json` и `accounts.json` не изменялись. В обычном чате выбор
аккаунта в меню Codex++ вызывает эту же операцию
([`hub/owl.cjs:276`](../hub/owl.cjs#L276)).

Готовые сторонние решения, найденные на GitHub:

- [Loongphy/codex-auth](https://github.com/Loongphy/codex-auth) — команда
  `codex-auth app` в экспериментальном режиме подменяет путь к CLI через
  `CODEX_CLI_PATH` и заявляет переключение без перезапуска для новых,
  восстановленных и продолженных чатов. В README прямо сказано, что это
  experimental и может сломаться после обновления Codex App.
- [Killow1998/EasyMultiProvider](https://github.com/Killow1998/EasyMultiProvider) —
  другой подход: разные подписки доступны как разные строки в списке моделей
  Codex (`Work/gpt-...`). Он не требует выхода из аккаунта, но это не прямой
  переключатель текущего входа и не замена логики Dots.
- [ilysenko/codex-desktop-linux, PR 1575](https://github.com/ilysenko/codex-desktop-linux/pull/1575) —
  opt-in переключатель локальных OAuth-аккаунтов в Linux-обёртке; Windows и
  Dots не покрывает.
- Сам [ugarchance/codex-plus-plus](https://github.com/ugarchance/codex-plus-plus) —
  исходное решение с `chatgptAuthTokens`, на котором основан этот репозиторий.

## Почему Dots не работают через текущий роутер

Ограничение доступа тут ни при чём: read-only запросы к `/backend-api/tbo/primary`
показали активный Dot у пяти из семи локальных аккаунтов (включая
нативный). Поэтому это не «нет Dots на Plus».

Проблема в том, что новый Dots-поток не распознаётся как поток,
принадлежащий аккаунту:

1. Dots создают/продолжают поток через **`thread/startAeon`**. Это видно и
   в macOS-, и в Windows-бандле 26.1215; для Dots ветка выбирает
   `mode: "durable"`, `threadStartKind: "aeon"` и именно этот метод.
2. Установленный Codex++ перехватывает для маршрутизации только
   `thread/start`, `thread/resume`, `thread/fork` и `turn/start`
   ([`hub/owl.cjs:443`](../hub/owl.cjs#L443),
   [`hub/owl.cjs:541`](../hub/owl.cjs#L541)). `thread/startAeon` в списке нет.
   Обработчик также не ставится на нелокальный host
   ([`hub/owl.cjs:391`](../hub/owl.cjs#L391)).
3. В `routing.json` этого профиля `autoRoute: true`, но в `threadOwner` есть
   только два обычных чата. Ни один `active_root_thread_id` Dots там не
   записан: Codex++ не узнал владельца Dots-потока.
4. При следующем `turn/start` в таком потоке `resolve({threadId})` видит
   `owner = null` и включает обычный авто-роутинг. Он выбирает аккаунт по
   остатку лимита, а не по владельцу Dots. В текущем профиле такой выбор
   совпадает с владельцем только одного из пяти Dots, а остальные Dots
   принадлежат другим аккаунтам.
5. Dots — это облачная сущность конкретного ChatGPT-аккаунта. Если
   app-server перед ходом войдёт другим `chatgptAuthTokens`, возвращается
   `The invoking thread is not attached to an active Aeon` (такой симптом
   описан в [openai/codex#51746](https://github.com/openai/codex/issues/51746))
   или запуск просто не проходит. В логах Codex++ вызовов
   `thread/startAeon`/`orbit_daily_limit` за проверяемый период нет, то есть
   Dots-запросы не доходили до локального app-server как обычные чаты.

Дополнительный риск: вход `chatgptAuthTokens` меняет Codex-сессию, но
ChatGPT-поверхности (Chat/Work/Dots) в 26.1209 читают отдельный снимок
`authMethod`/`authenticatedAccountId`. В бандле много проверок вида
`authMethod === "chatgpt"`; для `chatgptAuthTokens` они не обязаны совпадать.
Это объясняет, почему после переключения аккаунта Dots могли появляться
только после перезапуска.

## Что нужно, чтобы Dots действительно работали (проект исправления)

1. Перехватывать `thread/startAeon` на том же host, который его исполняет.
   Если это отдельный durable-host, а не `local`, подключать его
   requestClient отдельно, а не полагаться на `m.hostId === "local"`.
2. После создания Dots-потока записывать его `threadId` → аккаунт-владелец
   в отдельную карту `aeonThreadOwner`, не смешивая с обычным `threadOwner`.
3. В `turn/start` и `thread/resume` для потока с `threadSource/threadKind = aeon`
   **никогда** не вызывать общий `chooseAccount` и не переключать аккаунт
   посреди хода. Если владелец неизвестен — оставлять текущий вход и,
   возможно, один раз лениво заполнить владельца через `/tbo/primary`.
4. Смену подписки для Dots делать только на границе хода, когда Dots-диалог
   ещё не начат: сначала `account/login/start`, дождаться `account/updated`
   и **только потом** отправлять `turn/start`/`thread/startAeon`. Автоматически
   повторять запрос после `usageLimitExceeded` нельзя, если неизвестно, был
   ли он принят сервером.
5. Для лимитов Dots нужен отдельный сигнал (`orbit_daily_limit`,
   `orbit_subagent_throughput_limit`) и отдельная политика. Просто подменить
   аккаунт у уже существующего Dots-потока нельзя: его Aeon-привязка не
   переносится.

Живой клик по Dots в GUI не выполнялся: macOS не выдала разрешение на
управление Codex++ (APP_ACCESS_TIMED_OUT). Вывод основан на исходниках
установленного бандла, содержимом `routing.json`, read-only ответах API
Dots и логах app-server. После исправления нужен один реальный тест:
создать Dots у аккаунта A → отправить сообщение → переключить подписку
на B → вернуться к A и убедиться, что поток A запускается без рестарта.
