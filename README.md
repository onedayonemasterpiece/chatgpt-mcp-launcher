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

If an old Launcher is already loaded from a different folder **in the same Chrome profile**, disable that old copy to avoid duplicate heartbeats. A new Chrome extension ID cannot automatically inherit the previous token. Enter the device token only in the extension's local popup, never in Slack or GitHub. Relay URL: `https://ideas.kenigevents.ru/chatgpt-launcher`; the primary device ID is `desktop`. If the same directory was already loaded in Chrome, there is no need to reinstall.

## Two Chrome profiles on one Windows computer

The supported two-account setup uses **one Windows updater, one unpacked extension directory and one Relay**, loaded independently in two Chrome profiles under the same Windows user. Chrome's `storage.local` is profile-specific, so the two profiles keep different device IDs and tokens even though they point to the same source directory.

1. Run the one-time Windows installer above **once**. It creates the single scheduled task `ChatGPT MCP Launcher Updates` and the shared directory `%LOCALAPPDATA%\\ChatGPTMcpLauncher\\source\\chatgpt-launcher\\extension`. Do not run `install.ps1 -Install` a second time for the second Chrome profile.
2. In the first Chrome profile, keep the existing unpacked extension and configure `device ID = desktop` with the existing device token. The relay displays it as **Маяк**.
3. Open the second Chrome profile (signed into the second ChatGPT account). Go to `chrome://extensions`, enable Developer mode, select **Load unpacked**, and choose the exact same directory: `%LOCALAPPDATA%\\ChatGPTMcpLauncher\\source\\chatgpt-launcher\\extension`.
4. Open the extension popup in that second profile and configure the same Relay URL, `device ID = fregat`, and the separately provisioned Fregat device token. Enable command acceptance and save. Its popup should identify the device as **Фрегат** after its first heartbeat.
5. Connect the Launcher MCP in the second ChatGPT account to the same Relay URL using the existing `LAUNCHER_MCP_TOKEN` — both ChatGPT accounts use the same MCP connection. To target the second profile, pass `launcher: "Фрегат"`; `launcher: "Маяк"` targets the first profile.

The second Chrome profile does **not** get a second updater task. The single Windows task downloads and atomically installs one revision into the shared directory. Each loaded Chrome profile independently sees the shared revision marker and reloads its own extension worker; each profile then reports its active revision and integrity to the Relay. Thus a source update is installed once but activated and verified in both Chrome profiles. The update button in either profile invokes that same per-user updater. This setup assumes both Chrome profiles run under the same Windows user; a different Windows user has a separate `%LOCALAPPDATA%` and requires its own one-time installer.

### Server-side device and MCP policy

Keep the existing `LAUNCHER_MCP_TOKEN` unchanged for the primary account. `LAUNCHER_DEVICES_JSON` accepts legacy string tokens or named device objects. Add the second device without replacing the existing desktop token:

```json
{
  "desktop": {
    "token": "<existing-desktop-device-token>",
    "name": "Маяк",
    "book_slots": 11
  },
  "fregat": {
    "token": "<new-fregat-device-token>",
    "name": "Фрегат",
    "book_slots": 11
  }
}
```

Both ChatGPT accounts use the same existing `LAUNCHER_MCP_TOKEN`; do not add a per-account `LAUNCHER_MCP_CLIENTS_JSON` entry. The existing MCP token can address both devices. The only separate credentials are the per-device tokens in `LAUNCHER_DEVICES_JSON`, so each Chrome profile authenticates only as its own device. For the existing first installation, the legacy string entry `"desktop": "<existing-token>"` remains valid: the Relay preserves that token and automatically displays the device as **Маяк**. You do not need to rotate the current device token or reconfigure the first Chrome profile. Book imports discovered automatically enter one common pool and are assigned to whichever device has a free slot and the lower normalized load. A task is not permanently pinned to a profile: after each completed ChatGPT turn, its next turn may be created in the other profile. An individual conversation remains associated with the profile that created it; recovered or yielded RKB checkpoints are polled independently and do not consume a reader slot while unavailable.

Use `chatgpt_list_devices` to inspect both names, online state, active/installed revisions and slot counts. For a new independent `chatgpt_start`, omit both `launcher` and `device_id`: the Relay initially prefers the online, command-enabled, runtime-verified profile with fewer `queued + claimed` browser jobs (ties prefer **Маяк**), but the start remains in the common queue until a verified poller claims it. Whichever profile becomes ready first may claim that shared start, so a busy profile cannot strand a new window while the other poller is idle. On claim, the Relay binds the job and new conversation to the actual claimant; all later conversation operations remain with that owner. Internal RKB start turns use the same common queue, while the Relay preserves the limit of 11 active book slots per profile. Pass `launcher: "Маяк"` or `launcher: "Фрегат"` to pin an independent start explicitly. `chatgpt_continue`, `chatgpt_read_reply`, `chatgpt_open`, `chatgpt_close_chat`, retry and reconciliation stay on the profile that owns the conversation/job; persistent goal windows use the shared start queue and are claimed by whichever eligible, less-loaded profile polls first; later chat operations and predecessor cleanup remain with the profile that owns each conversation. Both ChatGPT accounts may target either profile using the same MCP connection. Each Chrome profile keeps its own serial browser poller (one browser command at a time); the two profiles execute independently and can therefore work in parallel. This does not create multiple concurrent browser actions inside one Chrome profile. The automatic RKB capacity is 11 + 11 = 22 independent reader slots. Both accounts draw from the same RKB inventory and durable queue; there is no separate per-account book backlog or permanent book-to-profile allocation.

## Low-impact automatic updates

Windows Task Scheduler checks the public GitHub commit SHA **once every 15 minutes**. When unchanged, no code is downloaded or installed; there is no continuously running local process and no Git requirement. Only when the SHA changes does the updater fetch the small ZIP archive, verify the locally written files and update the unpacked extension. Chrome automatically reloads when it observes the version marker.

The update task uses the configured installation directory and runs on battery power too.
Installation and a completed manual check refresh this task registration.

### Manual update from Chrome

Open the extension popup and select **«Проверить и установить обновления»**. The button uses the Windows protocol `chatgpt-mcp-update://check` registered for your current user by `install.ps1 -Install`, and launches a **hidden, short-lived Windows Script Host** updater. Chrome may ask to confirm opening the registered Windows app; accept to proceed. A PowerShell window should not appear. The popup reads a tiny local status file while open and reports **checking**, **no updates/current**, **updated**, or **error**. If the popup closes, reopen it to see the latest recorded result. A manual invocation that finds another scheduled/manual check holding the updater mutex leaves that check's status untouched; it must not overwrite an in-progress update with a synthetic contention error. The updater checks the public GitHub SHA and downloads code **only when a new commit exists**. It does not need a resident background process, Git, an admin account or dot.

**After upgrading from the earlier visible-PowerShell handler:** the new updater repairs the protocol registration during its next successful scheduled check (within the normal 15-minute interval). The previously installed handler may display a PowerShell window once during that transition. The new handler executes silently after registration. You can confirm it with the Windows acceptance workflow linked below.

The very first setup must still load the unpacked extension once in `chrome://extensions` from the installation path. If the old extension was loaded from a different directory, disable the old one and select the new public directory. The button cannot install code into a Chrome extension that has never been loaded in Chrome.

The extension reports `active_revision` (version of the loaded background worker), `installed_revision` (disk version), `runtime_integrity`, `updater_state`, `updater_checked_at`, and `commands_enabled` through the authenticated HTTPS device endpoint. This is available through the extension popup and `chatgpt_device_status(device_id="desktop")`. The server releases queued work only after a fresh authenticated heartbeat, explicit `commands_enabled=true`, a matching worker-identity header and `runtime_integrity=ok`. An older but internally consistent revision is eligible; revision age and a newer disk marker do not by themselves block delivery. If the loaded code's actual files fail their SHA checks during an in-place update, the poller waits for Chrome to reload the consistent worker, while the queued task remains queued.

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
`processing/wait` и недоступность RKB не создают новые ходы. Настоящее молчание
определяется по отсутствию новой завершённой TEXT+SEM-страницы и свежего
прогресса модели при свежем RKB `staged/continue_pages`; порог — **8 минут**.
Каждый автоматический следующий ход книги открывается в новом чате; предыдущий
chat receipt остаётся в durable task. Подтверждённое `finalized/done` освобождает
слот. Снимок до конца хода не разрешает продолжение.

Явно переданный массив `book.books[]` остаётся последовательным: следующая
книга в этом списке начинается только после RKB `finalized/done` предыдущей.
Это не параллельный режим. Автоматический RKB discovery создаёт отдельную
durable `book_task` на каждый новый `ingestion_id`. `book_slots` — ёмкость
каждого Chrome-профиля отдельно (0–11), а не общий лимит пула. При текущих
`desktop/Маяк=11` и `fregat/Фрегат=11` общая ёмкость — **22 независимые книги**.
`LAUNCHER_BOOK_CONCURRENCY` задаёт fallback для основного или единственного
профиля и не обрезает сумму слотов двух профилей. У каждой книги свои job/chat
receipts и свой RKB checkpoint. Ожидающие задачи сохраняются в той же durable
очереди; после освобождения слота его получает следующая книга. Нового
планировщика или отдельной очереди нет.

**Отдых только книжных импортов (решение владельца о нагрузке, не лимит провайдера).**
Рабочий период каждого книжного окна начинается после первой подтверждённой
доставки его команды в Chrome. Текущее значение — **8 часов**; после окончания
выданного хода (модель `done`/`page_completed` или подтверждённое состояние
RKB, позволяющее безопасно отпустить ход) начинается **полный час отдыха**.
Другие окна заканчивают работу и отдыхают независимо. `book_cycles` сохраняет
цикл по ID книжного задания; перезапуск Relay и смена книги не сокращают паузу.
Уже выполняемый ответ и `processing/wait` RKB не обрываются на границе рабочего
окна. При обновлении старый общий цикл копируется существующим активным окнам
без сброса времени работы или уже назначенного отдыха.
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
существующий порог 8 минут без завершённой TEXT+SEM-страницы при свежем RKB `staged/continue_pages` и без свежего прогресса модели. Подтверждение кнопки Stop,
скриншот и ручная сверка не являются условием продолжения или начала отдыха.
При `processing/wait` читатель проверяет status не чаще раза в 30–60 секунд;
после пяти ответов wait заканчивает ход, дальнейшее продолжение выполняет relay.
Работающий чат сохраняется независимо от возраста. Завершённый ход без
новой принятой страницы не получает немедленное продолжение; применяется то же
правило 8 минут без завершённой TEXT+SEM-страницы при свежем RKB
`staged/continue_pages`. Если два подтверждённых окна-замены подряд не
привели к TEXT+SEM-прогрессу, Launcher отправляет одно уведомление и переводит
книгу в часовой cooldown: её durable-задача и RKB checkpoint сохраняются,
но слот может занять другая книга. После часа тот же `ingestion_id`
автоматически возвращается в очередь; это не RKB `failed` и не успешное
завершение. Время обращения
показывает активность читателя; один `status` без новой принятой страницы
не вызывает немедленное продолжение законченного хода. Начальный счётчик страниц сохраняется с заданием и переживает перезапуск.
Только авторитетный RKB `failed/blocker` остаётся терминальной ошибкой книги;
две пустые замены чата сами по себе не являются такой ошибкой.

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


Текущий default рабочего цикла — восемь часов чтения и один полный час отдыха.
`LAUNCHER_BOOK_WORK_HOURS` остаётся штатным override рабочего периода; прежний
временный шестичасовой override больше не является текущей конфигурацией.
Этот параметр влияет только на рабочее окно книжного Relay; он не связан с
lifetime Kaggle notebook или PostgreSQL writer ownership.
