# ChatGPT MCP Launcher

Public Chrome MV3 extension, protected MCP relay and lightweight Windows updater. It opens or continues **existing ChatGPT conversations** in the user's authenticated Chrome. It never copies browser cookies. Results come from ChatGPT itself: every prompt asks the conversation to report back through the launcher app (`chatgpt_report`); the last reply can also be read on an explicit `chatgpt_read_reply` call. MCP workflow and owner decisions: [docs/multiagent-resume-20261021.md](docs/multiagent-resume-20261021.md).

## Windows: one-time installation

Paste these lines together in ordinary Windows PowerShell:

```powershell
$installer = Join-Path $env:TEMP 'chatgpt-mcp-launcher-install.ps1'
Invoke-WebRequest 'https://raw.githubusercontent.com/onedayonemasterpiece/chatgpt-mcp-launcher/main/install.ps1' -UseBasicParsing -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -Install
```

The installer requires no Git, administrator rights, dot, ChatGPT Desktop or SSH tunnel. It downloads an archive from the **public** GitHub repository by its verified commit SHA.

Once installed, in Chrome navigate to `chrome://extensions`, enable Developer mode and **Load unpacked** from:

```text
%LOCALAPPDATA%\ChatGPTMcpLauncher\source\chatgpt-launcher\extension
```

If an old Launcher is already loaded from a different folder, disable the old extension before using this one, to avoid duplicate heartbeats. A new Chrome extension ID cannot automatically inherit the previous token. Enter the device token only in the extension's local popup, never in Slack or GitHub. Relay URL: `https://ideas.kenigevents.ru/chatgpt-launcher`; device ID: `desktop`. If the same directory was already loaded in Chrome, there is no need to reinstall.

## Low-impact automatic updates

Windows Task Scheduler checks the public GitHub commit SHA **once every 15 minutes**. When unchanged, no code is downloaded or installed; there is no continuously running local process and no Git requirement. Only when the SHA changes does the updater fetch the small ZIP archive, verify the locally written files and update the unpacked extension. Chrome automatically reloads when it observes the version marker.

The update task uses the configured installation directory and runs on battery power too.
Installation and a completed manual check refresh this task registration.

### Manual update from Chrome

Open the extension popup and select **«Проверить и установить обновления»**. The button uses the Windows protocol `chatgpt-mcp-update://check` registered for your current user by `install.ps1 -Install`, and launches a **hidden, short-lived Windows Script Host** updater. Chrome may ask to confirm opening the registered Windows app; accept to proceed. A PowerShell window should not appear. The popup reads a tiny local status file while open and reports **checking**, **no updates/current**, **updated**, or **error**. If the popup closes, reopen it to see the latest recorded result. The updater checks the public GitHub SHA and downloads code **only when a new commit exists**. It does not need a resident background process, Git, an admin account or dot.

**After upgrading from the earlier visible-PowerShell handler:** the new updater repairs the protocol registration during its next successful scheduled check (within the normal 15-minute interval). The previously installed handler may display a PowerShell window once during that transition. The new handler executes silently after registration. You can confirm it with the Windows acceptance workflow linked below.

The very first setup must still load the unpacked extension once in `chrome://extensions` from the installation path. If the old extension was loaded from a different directory, disable the old one and select the new public directory. The button cannot install code into a Chrome extension that has never been loaded in Chrome.

The extension reports `active_revision` (version of the loaded background worker), `installed_revision` (disk version), `runtime_integrity`, `updater_state`, `updater_checked_at`, and `commands_enabled` through the authenticated HTTPS device endpoint. This is available through the extension popup and `chatgpt_device_status(device_id="desktop")`. The server will not release queued work to an unverified, outdated or disabled extension.

Run a manual status or check:

```powershell
& "$env:LOCALAPPDATA\ChatGPTMcpLauncher\updater.ps1" -Status
& "$env:LOCALAPPDATA\ChatGPTMcpLauncher\updater.ps1" -Check
```

Disable scheduled updates with `schtasks.exe /Change /TN "ChatGPT MCP Launcher Updates" /DISABLE`, or re-enable using `/ENABLE`.

Chrome must be open for an update to take effect; scheduled checks can run even while Chrome is closed. No prompts are resent automatically after an uncertain send.

## Refreshing ChatGPT plugin tools after a deploy

After a deploy that adds or changes MCP tools of a ChatGPT plugin (for RKB: «Kalinigrad base»), the deploying agent calls `chatgpt_refresh_plugin_tools` with the plugin settings URL `https://chatgpt.com/settings/plugins-settings/plugin_<id>`. Chrome opens that page, presses «Обновить инструменты» / «Refresh tools» once, waits until the button is ready again (about 10 s), closes the tab and reports `refreshed`. If the button is not found nothing is pressed (`blocked`); if it stays busy for 30 s the tab is left open (`needs_review`). No chat is touched. The agent then checks the new tools in an existing chat and reports in the coordination thread and to the owner.

## Security boundaries

Failed browser jobs retain categorical `page_state` evidence: home/conversation/auth URL kind, document loading state, visible editor count and a standard title hint (`challenge`, `login`, `application_error`, or `other`). Read-only reconciliation returns the same existing categories without waiting for a composer or treating page state as completion proof. The hint is an observation, not a diagnosis or retry permission. Raw titles, URL queries/fragments and page text are not retained in these fields. Chrome injection errors also append only the current tab origin category (`chatgpt`/`external`) and loading status, or `tab unavailable`; they never retain redirected URLs. Older receivers report unknown/null for the added evidence; relay and Chrome updates are both needed to observe it live.

Only the Chrome device endpoints are exposed by the HTTPS proxy. MCP itself remains private. No API keys, passwords or cookies should ever be included in this repository. Source publication is separate from configuring the private relay and server infrastructure.

Run `npm test` to test the relay, extension logic and version reporting; mock tests are not live ChatGPT acceptance.

## RKB: автономное чтение очереди книг

Один `chatgpt_start` с первым `prompt`, уникальным `request_id`,
`slack_thread_url` и объектом `book` создаёт долговечную задачу:

~~~json
{
  "book": {
    "books": [
      {"ingestion_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"},
      {"ingestion_id": "11111111-2222-3333-4444-555555555555", "telegram_original": "t.me/c/1/2"}
    ]
  }
}
~~~

Тексты `prompt` и `continuation_prompt` вызывающего в книжные ходы **не передаются**: окно получает только книгу, `ingestion_id` и короткий footer, правила импорта — из инструкций MCP RKB.

Книги идут **в указанном порядке**; подтверждённый RKB
`state=finalized, next_action=done` создаёт новый чат через уже
имеющийся `start` для следующей книги. Лишь `finalized/done` на **последней**
книге завершает всю задачу. `failed/blocker` — настоящий блокер RKB.
Обычные `chatgpt_report(done)` или доказанное `page_completed` означают
только конец **одного хода**, они **не** завершают книгу. Входной `books`
резервирует уникальные ingestion UUID среди активных задач.
Первый `job_id` также является `book_task_id`. Прогресс виден
в `chatgpt_task_status(job_id).book_task`.

**RKB — источник живости и завершения.** На существующем минутном tick
Relay запрашивает owner-scoped inventory через read-only
`GET /internal/import/activity` без query-параметров. RKB возвращает
незавершённые ingestion назначенного служебного principal с их безопасными
снимками активности. Уже зарегистрированные книжные задачи по-прежнему
опрашиваются точечно через `GET /internal/import/activity?ingestion_id=UUID`.

Новый `book_task` добавляется в существующую durable `book_tasks`, только
если RKB вернул `staged/continue_pages` и `last_operation_at` старше
**60 минут**. `processing/wait`, недоступный RKB, неизвестное или пустое
время и ingestion, уже присутствующий в очереди, не создают второй старт.
Повторный inventory идемпотентен. При временной недоступности Chrome задание
остаётся в очереди до восстановления существующего browser connection.
Inventory GET не запускает Kaggle, не читает текст книги и не меняет activity.

`last_operation_at` берётся из RKB `book_pages`/`book_ingest`, а не
из действий на странице ChatGPT. Часовой порог относится только к обнаружению
ещё не зарегистрированных ingestion. Для уже зарегистрированных задач
продолжают действовать прежние правила живости: `processing/wait` и
недоступность RKB не создают новые ходы; холодный ответ остаётся в своём
выданном ходе; настоящее молчание без завершённого ответа определяется
существующим порогом **20 минут**.

Каждый автоматический следующий ход книжного импорта отправляется через
`start` в новую беседу ChatGPT, а не через `continue` в старую. Это относится
и к обычному переходу после TEXT+SEM-прогресса, и к восстановлению после
тишины. Уже поставленные в очередь старые книжные `continue` перед доставкой
также преобразуются в новый чат; обычные не-книжные `continue` не меняются.
Идентификатор ingestion и инструкция полного продолжения передаются в новую
беседу, поэтому читать или фокусировать предыдущую для восстановления не нужно.

Read-only `reconcile` известной беседы проверяет только уже открытую вкладку:
он не создаёт её заново и не активирует/не фокусирует старое окно. Если точная
вкладка отсутствует или неоднозначна, результат остаётся неизвестным; дальше
действует обычное правило восстановления по RKB activity.

Книжные очереди допускаются по порядку в шесть обычных слотов. Остальные списки и
их prompts сохраняются; после завершения списка слот получает следующая очередь.
Ограничение применяется и при выдаче команды в Chrome, без второго планировщика.

**Отдых только книжных импортов (решение владельца о нагрузке, не лимит провайдера).**
Рабочий период каждого книжного окна начинается после первой подтверждённой
доставки его команды в Chrome. На границе **8 часов** Launcher прекращает
выдачу новых `start/continue` этому окну, сохраняя уже выполняемый ответ и
`processing/wait` RKB. После окончания его хода (модель `done`/`page_completed`
или подтверждённое `staged/continue_pages` и 20 минут настоящей тишины)
начинаются **полный 1 час отдыха**. Другие окна заканчивают работу и
отдыхают независимо. `book_cycles` сохраняет цикл по ID книжного задания;
перезапуск relay и смена книги не сокращают паузу. При обновлении старый
общий цикл копируется существующим активным окнам без сброса времени работы
или уже назначенного отдыха.
В book-only prompt срока нет: ход, выданный перед границей, работает обычной
длины, а отдых начинается после его завершения. Правила импорта prompt не
повторяет — они в инструкциях MCP RKB.

В `book_task.rest_until` видно UTC-время возобновления; пока
завершается ход этого окна, срок ещё неизвестен, `state=active` остаётся.
На восьмичасовой границе Launcher переводит ещё не выданные книжные
`start/continue` в `expired` с причиной `Book rest`. Новые ходы этого окна
до окончания отдыха не выдаются; переход `finalized → nextbook` также
не создаёт новый чат во время паузы. После отдыха существующий book driver
однократно продолжает тот же `ingestion_id` через `book_ingest(status)`,
в том числе после отменённой до доставки команды; принятые страницы не
повторяются. Обычный 15-минутный TTL очереди не меняется.
DEV/search, read/close, обновления и диагностика исполняются всё время.
Эта политика не гарантирует лимитов провайдера.
Relay не опрашивает DOM и не создаёт поминутных read/reconcile jobs во время
чтения: живость определяется операциями RKB, завершение хода — callback модели
или уже полученным подтверждением страницы. Если callback потерян, действует
существующее правило 20 минут без операций RKB. Подтверждение кнопки Stop,
скриншот и ручная сверка не являются условием продолжения или начала отдыха.
При `processing/wait` читатель проверяет status не чаще раза в 30–60 секунд;
после пяти ответов wait заканчивает ход, дальнейшее продолжение выполняет relay.
Работающий чат сохраняется независимо от возраста. Завершённый ход без
новой принятой страницы не получает немедленное продолжение; применяется то же
правило 20 минут тишины. Новое окно одной книги создаётся **не чаще одного
раза в 20 минут**. Если два подтверждённых окна-замены подряд
не привели к новой принятой странице, Launcher отправляет **одно** фактическое
уведомление в `slack_thread_url`, но задача остаётся активной.
После новой принятой страницы отсчёт начинается заново. Время обращения
показывает активность читателя; один `status` без новой принятой страницы
не вызывает немедленное продолжение законченного хода. Начальный счётчик
страниц сохраняется с заданием и переживает перезапуск. Итоговая остановка
способна отправить отдельное одно сообщение.

На существующем минутном цикле Launcher закрывает вкладки завершённых
книжных задач и прежние вкладки после подтверждённой доставки в новое окно.
Текущая вкладка активной книги остаётся открытой. Закрытие использует обычный
`close`: история ChatGPT сохраняется, чужие вкладки не затрагиваются.
Если ответ ещё пишется, закрытие повторяется на следующем цикле; вкладка
с несохранённым черновиком остаётся открытой без автоматических повторов.

**Явный отказ клиентской защиты OpenAI:** если именно клиент ChatGPT
отклонил `book_ingest(stage)` **до** RKB handler, читатель сообщает
`chatgpt_report(status="blocked", failure_kind="client_safety_rejection",
summary="<точный текст отказа>")`. Причина отказов неизвестна, единичные могут не
повторяться (решение владельца 03.11): первый отказ по книге без уведомления даёт
один повтор той же книги тем же обычным prompt в новом чате через 20 минут
(structured log `book_safety_retry`). Повторный отказ по той же книге завершает её
попытку с ошибкой, отменяет ещё не отправленные продолжения и переводит список
к следующей независимой книге.
Обычные `done` и `blocked` без `failure_kind` не подменяют статус RKB.
Серверный `failed/blocker` также не удерживает остальные книги списка.
По каждой ошибке есть одно уведомление в координационный Slack-тред и structured log;
квитанция уведомления переживает перезапуск. Список с ошибкой завершается как `failed`,
а не как успешно импортированный. Ручного состояния ожидания оператора нет.
Причина клиентского отказа расследуется по исходному событию и предшествующим операциям.

**Конфигурация на сервере (только защищённый runtime конфиг):**

- `LAUNCHER_RKB_ACTIVITY_URL=http://127.0.0.1:8000/internal/import/activity`
- `LAUNCHER_RKB_ACTIVITY_TOKEN` — отдельный сервисный Bearer, не токен владельца.
- `LAUNCHER_RKB_SERVICE_CREDENTIAL_ID` — UUID сервисного credential.
- `LAUNCHER_RKB_SERVICE_CREDENTIAL_EPOCH` — выданный RKB epoch.
- `LAUNCHER_SLACK_BOT_TOKEN` — для доставки уведомлений в заданный тред.

RKB требует `X-RKB-Service: launcher-import-watch`,
`X-RKB-Service-Credential` и `X-RKB-Service-Epoch` вместе с Bearer.
Секретов в URL, владельческого OAuth, дополнительных сервисов
и чтения DOM для живости нет. Пока PR RKB не установлен,
интерфейс проверяется через внедрённый `bookActivityReader`-двойник
в `makeRelay`. Дополнительного MCP-инструмента для ручной
передачи активности нет.

**Селекторы:** текущий RKB activity endpoint принимает только UUID,
поэтому для сохранённого `telegram_original` нужно передавать также
связанный `ingestion_id` из списка оригиналов. Только locator **без UUID**
отклоняется до появления read-only resolver в RKB: Launcher не может
доказать активность или завершение для такого ввода. Это ограничение
контракта RKB, а не повод доверять модели.

После ревью/merge и установки Шкипером требуется живой тест
сервисного доступа по loopback, двух параллельных **разных** книг,
полного перехода и однократных Slack-уведомлений. Успешный `npm test`
сам по себе не является live-приёмкой.

### Browser dispatch lifetime

A Chrome call that never returns cannot hold the device queue forever: send actions use the relay’s existing 15-minute claim lifetime. A timed-out send remains unconfirmed and is not automatically resent. The page driver checks the same claim time before every submission, so a delayed old script cannot click Send after the queue has moved on.


Temporary allocation incident override: `LAUNCHER_BOOK_WORK_HOURS=6` extends only
the existing reader work window. The default remains three hours. Existing issued
turns, assigned 35–90 minute rests, accepted pages and pause timestamps are retained.
Remove this environment override when the incident ends; it is unrelated to the
Kaggle notebook lifetime or PostgreSQL writer ownership.
