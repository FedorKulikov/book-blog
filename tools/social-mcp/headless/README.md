# Headless-профиль для автоматизации @bukleb (Phase 1)

Overlay подключает Telegram-only Social MCP к встроенному профилю `headless`,
не затрагивая профиль `desktop`.

## Запуск

```powershell
cd C:\Users\Fedor\projects\book-blog
dsh --profile headless --patch tools\social-mcp\headless\smm-headless.patch.yml "<задача>"
```

Проверка состава без запуска агента:

```powershell
dsh --profile headless --patch tools\social-mcp\headless\smm-headless.patch.yml --dump-config
```

## Секреты

Токен бота не хранится в этом файле: в `env` стоит ссылка
`${credential:TELEGRAM_BOT_TOKEN}`, значение подставляет штатное хранилище DSH
(`$DSH_HOME/.credentials.yaml`). `SOCIAL_SOCKS_PROXY`, `SOCIAL_STATE_DIR` и
адресат `@bukleb` секретами не являются.

## Маршрут модели и credentials

Штатный профиль `headless` не запускался по двум причинам, обе устранены в overlay:

1. Запись `credentials` (`@deepseek-ai/dsh-credentials-local`) в нём **выключена**
   (`disabled: true`), поэтому провайдер не мог разрешить `apiKeyEnv` и падал с
   `MISSING_CREDENTIAL`. Overlay включает запись и указывает существующий файл
   хранилища: `path: C:\Users\Fedor\.dsh\.credentials.yaml`. В конфигурации
   только путь — значений секретов там нет.
2. Ключ официального маршрута `deepseek-official` (`refs.DEEPSEEK_API_KEY`)
   хранилище отдаёт, но DeepSeek отвечает
   `Authentication Fails, Your api key: ****2ad1 is invalid`. Поэтому overlay
   описывает **тот же рабочий маршрут, что и desktop**: `polza`
   (OpenAI-совместимый Chat Completions Пользы), модель
   `deepseek/deepseek-v4.1-flash`, `apiKeyEnv: POLZA_API_KEY`,
   `baseURL: https://polza.ai/api/v1`. Плагин Пользы в headless-профиль не
   устанавливается: маршрут поднимает штатный адаптер `llm-pi-ai`.

Как DSH разрешает ссылки: в конфигурации указывается **имя** ключа
(`apiKeyEnv: POLZA_API_KEY`), значение берётся из хранилища credentials при
каждом запросе; сохранённое значение имеет приоритет над переменной окружения.
Поэтому ротация ключа не требует правок конфигурации, а секреты не попадают
ни в overlay, ни в Git.

Проверено: `dsh --profile headless --patch … "<задача>"` завершается с кодом 0
без интерактивного диалога; Social MCP подключён (`social_status`,
`journal_tail`, `telegram_bot_rights`, `telegram_channel_info`, `draft_create`,
`draft_list`, `draft_show`), `publish_draft` отсутствует.

## Права и автономность

- `approval: never` в DSH не «разрешать всё», а «не спрашивать»: политика
  approval-плагина вычисляется как
  `(DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'`,
  и режим `never` отклоняет действия, требующие одобрения, автоматически.
  Поэтому в Phase 1 он **не включается**: прогон идёт на дефолтном
  `workspace-write` + `approval: ask`, а read-only MCP-инструменты одобрения не
  требуют.
- Минимальные права: в overlay выключены `SOCIAL_ENABLE_PUBLISH_TOOL`,
  `SOCIAL_PUBLISH_ENABLED` и `SOCIAL_AUTOPUBLISH_TELEGRAM`, поэтому
  `publish_draft` не регистрируется вовсе. Флаги профиля `desktop` не менялись.
- Phase 2: флаги публикации переключаются **здесь**, а не в `desktop`;
  вопрос `DSH_PERMISSION_MODE` решается только после подтверждения семантики
  `never` на отдельном прогоне.

## Ограничения

- `node` должен быть в `PATH` процесса, который запускает `dsh` (MCP-сервер
  стартует как `node .../server.mjs`); при запуске из Task Scheduler это надо
  обеспечить обёрткой.
- Прокси `127.0.0.1:10808` живёт в сессии пользователя, поэтому автозапуск
  имеет смысл только при входе пользователя в систему.
- Задача не создаёт и не публикует посты: перед публикацией обязателен
  программный гейт (`gate-cli.mjs`).

## Ручное восстановление редакционной блокировки

`editor_plan` и `draft_create_checked` берут атомарную блокировку
`<SOCIAL_STATE_DIR>/editor/locks/editor` (по умолчанию
`~/.dsh/social/editor/locks/editor`). Внутри лежит `owner.json` с полями
`pid`, `hostname`, `acquiredAt`, `token`.

Операции изменения статуса/текста черновиков (`draft_update`,
`draft_mark_published`, `publish_draft`, `resolve_unknown` и создание
черновика) используют единую блокировку
`<SOCIAL_STATE_DIR>/locks/draft-state` с тем же форматом `owner.json` и тем же
порядком ручного восстановления.

Автоматического снятия блокировки по TTL нет: аварийно оставшуюся блокировку
разбирает человек. При `editor_lock_busy` инструмент возвращает безопасные
сведения о владельце (`owner` и `metadata`); если метаданные отсутствуют,
повреждены или не прошли проверку, `owner` равен `null`, а блокировка остаётся
в силе.

Порядок действий:

1. Остановите MCP-сервер и убедитесь, что процессы `node .../server.mjs` не
   работают.
2. Прочитайте `owner.json`. Сверьте `hostname` с текущим хостом, а `pid` — с
   живым процессом. Если владелец ещё работает, блокировку не снимайте.
3. Если метаданные отсутствуют, повреждены, относятся к другому хосту или
   владелец не определён — не удаляйте каталог блокировки: это неопределённое
   состояние, требуется ручной разбор.
4. Только если тот же хост, `pid` подтверждённо мёртв, а `owner.json` валиден,
   переместите каталог блокировки в карантин вне хранилища (не удаляйте
   безвозвратно) и перезапустите MCP-сервер.

Планы в статусе `creating` после неопределённого результата автоматически не
разблокируются и не истекают: их разбирает человек по фактическому состоянию
черновика и журнала.
