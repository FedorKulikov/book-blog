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
