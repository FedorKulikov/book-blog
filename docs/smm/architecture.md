# SMM-система «Хлеба и букв» — архитектура (вариант A)

Проектируемая система органического продвижения: подготовка материалов, одобрение
каждой публикации владельцем, публикация через GitHub Actions, контроль результата
и отчётность.

**Статус на 3 декабря 2026 года:** архитектура и read-only пробы описаны в PR #124/#125.
PR #126 добавляет код защищённого draft ingress и offline-тесты, но не включает БД.
Таблиц SMM, миграций, RLS-политик, RPC-функций и секретов пока нет; без них маршрут
закрыт и возвращает 503. Публикационные workflow и реальные запросы к площадкам не созданы.

Telegram — целевая первая площадка для автоматизации после отдельного теста публикации.
VK пока остаётся ручным каналом: право вызова wall.post ключом сообщества документально
не подтверждено.

## 1. Границы доверия и роли

| Участник | Учётные данные | Разрешённые действия | Запрещённые действия |
|---|---|---|---|
| Агент DSH | только SMM_DRAFT_TOKEN в credentials DSH | подготовить материал, создать/изменить черновик через /api/smm/drafts | одобрять, публиковать, читать ключи Supabase, выполнять прямой SQL |
| Серверный маршрут сайта | отдельный Supabase Secret API Key в серверном окружении | проверить SMM_DRAFT_TOKEN и вызвать только draft-функции | отдавать Supabase Secret API Key агенту или клиенту |
| Владелец | сессия Supabase Auth, роль admin в защищённом profiles.role | просмотреть черновики, одобрить конкретную публикацию, разрешить ручной повтор unknown, отменить | менять уже одобренный payload без нового одобрения |
| GitHub Actions runner | отдельный Supabase Secret API Key и токен целевой площадки из Environment smm-production | получить одобренную задачу, отправить её и зафиксировать результат | создавать/одобрять черновики, менять payload или поля одобрения |
| Внутренняя роль БД smm_internal | NOLOGIN, без BYPASSRLS, без внешнего ключа | выполнять строго ограниченные внутренние функции | использоваться как API-роль, иметь вход по паролю или токен |

**Агент не получает Supabase API key.** DSH хранит только отдельный токен SMM_DRAFT_TOKEN
длиной не менее 32 случайных байт. Маршрут /api/smm/drafts сравнивает Bearer-токен
constant-time, ограничивает тело 64 KiB, принимает только application/json и три
операции создания/обновления черновика. Токен не попадает в логи. Сервер вычисляет
SHA-256 fingerprint токена и передаёт только его в smm_check_draft_rate_limit;
сам токен не сохраняется в БД. Лимит по умолчанию — 30 запросов за 60 секунд на один
токен; проверка должна быть атомарной на стороне БД, не in-memory serverless cache.
Адресат каждого post сверяется с конфигурационным allowlist SMM_TELEGRAM_CHAT_ID или
SMM_VK_GROUP_ID.

### SQL-роль и API key — разные понятия

- service_role — встроенная роль PostgreSQL с атрибутом BYPASSRLS.
- Supabase Secret API Key вида sb_secret_... — ключ приложения для серверных запросов;
  он авторизует запросы через роль service_role. Это не отдельная SQL-роль и не ключ
  с выборочными правами на конкретные функции.
- Secret API Key обходит RLS. Поэтому RLS сама по себе не защищает таблицы от запроса
  с таким ключом. До проверки RLS PostgreSQL проверяет обычные GRANT; отсутствие
  табличного GRANT даёт отказ и для service_role.
- Использовать новые Secret API Keys, а не создавать новую зависимость от legacy
  service_role JWT key. Официальное описание: https://supabase.com/docs/guides/getting-started/api-keys
  и https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys
- По отдельному Secret API Key на серверный компонент (сайт и GitHub runner) удобно
  для независимой ротации. Но такие ключи всё равно отображаются в одну роль
  service_role и сами по себе не создают разные SQL-права.
- SMM_DRAFT_TOKEN — отдельный маршрутный секрет, не Supabase Secret API Key.
  Он хранится в credentials DSH.
- Серверный маршрут использует отдельный новый ключ SUPABASE_SMM_SECRET_KEY формата
  sb_secret_...; runner получает свой ключ из GitHub Environment smm-production.
  Это разные секреты для независимой ротации, но оба отображаются в роль service_role
  и сохраняют её BYPASSRLS/full-access свойства. Нельзя считать каждый ключ
  самостоятельной изолированной ролью.

Важное следствие: Secret API Key — привилегированный ключ с широким доступом и
BYPASSRLS. Его нельзя считать «узким» только потому, что он отдельный. Ограничение
достигается закрытыми табличными правами, набором разрешённых RPC-функций и тем,
что агенту не передаётся сам ключ.

## 2. Модель данных

Четыре таблицы в схеме public. Это проектируемая схема; до отдельного согласия владельца
ни одна таблица или миграция не создаётся.

~~~text
smm_materials
  id uuid primary key
  slug text unique not null
  title text not null
  brief text
  sources jsonb not null default []
  status text not null check in ('draft','archived')
  created_at timestamptz
  updated_at timestamptz

smm_posts
  id uuid primary key
  material_id uuid not null references public.smm_materials(id)
  platform text not null check in ('telegram','vk')
  scheduled_at timestamptz not null
  payload_canonical text not null
  payload_hash text not null
  status text not null check in (
    'draft','approved','claimed','sending','published','failed','unknown','cancelled'
  )
  approved_by uuid references auth.users(id)
  approved_at timestamptz
  retry_authorized_by uuid references auth.users(id)
  retry_authorized_at timestamptz
  idempotency_key text not null unique
  run_id text
  claimed_at timestamptz
  lease_expires_at timestamptz
  sending_started_at timestamptz
  attempts integer not null default 0
  external_id text
  post_url text
  last_error text
  created_at timestamptz
  updated_at timestamptz
  unique (material_id, platform)
  unique (platform, payload_hash)

smm_attempts
  id uuid primary key
  post_id uuid not null references public.smm_posts(id)
  run_id text
  phase text check in ('claim','sending','finish','recovery')
  started_at timestamptz
  finished_at timestamptz
  http_status integer
  api_error text
  outcome text

smm_receipts
  id uuid primary key
  platform text not null
  external_id text not null
  payload_hash text
  received_at timestamptz not null
  raw jsonb
  unique (platform, external_id)
~~~

Частичный уникальный индекс для external_id создаётся отдельной командой, а не
внутри определения таблицы:

~~~sql
CREATE UNIQUE INDEX smm_posts_platform_external_id_uidx
  ON public.smm_posts (platform, external_id)
  WHERE external_id IS NOT NULL;
~~~

### Решения модели

- Одобрение хранится только в smm_posts. У smm_materials нет approved_by и approved_at:
  один материал может иметь отдельные тексты для Telegram и VK, каждый проверяется отдельно.
- smm_materials.status имеет только draft и archived. Материал не «одобряется» как целое.
  Claim разрешён, если связанный материал не archived.
- В smm_posts нет отдельных полей body, payload jsonb или image_path. Единственный источник
  содержимого публикации — payload_canonical.
- platform и scheduled_at продублированы отдельными колонками для фильтрации очереди.
  Их значения обязаны совпадать с platform и scheduled_at внутри payload_canonical.
- В payload_canonical хранится полный конверт публикации: площадка, числовой адресат,
  текст, сведения об изображении и вложениях, параметры публикации и согласованное
  время размещения.
- Идентификатор адресата обязателен и числовой: Telegram chat_id или ID сообщества VK.
  Username может храниться как справочная подпись, но не используется для маршрутизации.
- Изображение и каждый файл вложения содержат относительный путь в приватном Storage,
  SHA-256 фактического файла и размер в байтах. Путь сам по себе не защищает от подмены.
- Список разрешённых адресатов дополнительно задаётся в серверной конфигурации.
  Раннер сравнивает ID из одобренного payload с TELEGRAM_CHAT_ID или VK_GROUP_ID
  из smm-production. Перенос в другой канал/сообщество требует нового одобрения.
- Для дедупликации действуют три ограничения: unique(material_id, platform),
  unique(idempotency_key) и unique(platform, payload_hash). Это дополнение к проверкам
  в коде, не их замена.
- idempotency_key вычисляется БД из идентификатора материала, площадки и payload_hash.
  Для Telegram он не заменяет ручную обработку неопределённого результата. Параметр VK guid
  можно использовать только после подтверждения его формата и поведения отдельным тестом.

## 3. payload_canonical и SHA-256

payload_canonical — одна каноническая JSON-строка. Поле payload jsonb не хранится.
Пример структуры (идентификатор адресата ниже условный):

~~~json
{
  "platform": "telegram",
  "addressee": {
    "chat_id": -1001234567890,
    "chat_username": "bukleb"
  },
  "scheduled_at": "2026-12-04T10:00:00Z",
  "body": "Книги для долгих зимних вечеров",
  "image": {
    "path": "smm/2026-12-04-dekabr.jpg",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "bytes": 184320
  },
  "attachments": [],
  "options": {
    "link_preview": true,
    "disable_notification": false
  }
}
~~~

Для VK структура addressee и options отличается, но принцип тот же: адресат,
содержимое и все параметры, влияющие на публикацию, находятся в каноническом конверте.

### Канонизация

1. Объекты сериализуются рекурсивно. Ключи сортируются по числовому порядку Unicode
   code point, а не через localeCompare и не через локаль среды.
2. Строки кодируются в UTF-8. Не-ASCII символы, включая кириллицу, не превращаются
   в последовательности \uXXXX. Экранируются кавычки, обратная косая черта и управляющие
   символы U+0000–U+001F по JSON; пробел, слеш и обычная кириллица дополнительно
   не экранируются.
3. Unicode-нормализация автоматически не выполняется: последовательности code point
   считаются разными данными и дают разные хеши.
4. Числа — только безопасные целые JavaScript Number. Дробные значения и -0 запрещены.
   Времена и даты передаются строками ISO 8601 UTC.
5. Порядок элементов массивов сохраняется. Отсутствующий ключ и ключ со значением []
   различаются.
6. Между JSON-токенами нет пробелов.

Node.js формирует canonical string из проверенного объекта. Серверный маршрут и раннер
должны использовать один общий модуль канонизации и одни тестовые фикстуры. Нельзя
принимать от агента произвольную пару «объект + _canonical» без проверки их соответствия.

PostgreSQL 17 имеет встроенную функцию pg_catalog.sha256(bytea); для этого хеширования
не требуется pgcrypto. Хеш считается от точных UTF-8 байтов canonical string:

~~~sql
encode(
  pg_catalog.sha256(convert_to(payload_canonical, 'UTF8')),
  'hex'
)
~~~

В smm_posts действует CHECK: payload_hash равен SHA-256 от payload_canonical.
БД также проверяет, что строка разбирается как JSON и что platform/scheduled_at внутри
конверта совпадают с индексируемыми колонками. Тестовые фикстуры обязаны подтвердить
одинаковый результат Node.js и PostgreSQL.

### Проверка перед одобрением и перед отправкой

- Маршрут создания черновика валидирует объект по схеме и сам формирует canonical string.
- БД проверяет JSON-синтаксис, platform, scheduled_at и hash.
- smm_approve_post(p_post_id) не принимает payload и не принимает новый текст.
  Функция одобряет уже сохранённое содержимое и записывает approved_by/approved_at.
- После одобрения draft-функции больше не могут менять запись: UPDATE разрешён только
  при status='draft'; прямой DML у API-ролей отозван.
- Раннер повторно проверяет canonical string, payload_hash, числовой адресат из allowlist
  и фактические байты каждого файла. Для изображения и каждого вложения он читает файл
  из приватного Storage, вычисляет SHA-256 и сравнивает с хешем в canonical payload.
- Несовпадение любого элемента — адресата, текста, параметра, пути/хеша файла или времени —
  означает отказ без отправки и переход в failed с классифицированной локальной ошибкой.
  После одобрения любое содержательное изменение требует нового draft и нового одобрения.

## 4. Права таблиц, RLS и функции

Все четыре таблицы находятся в public, поэтому в миграции для каждой включается RLS.
Права на строки и права на таблицу — разные уровни; оба должны быть явно определены.

### Табличные права

- anon: нет доступа к SMM-таблицам.
- authenticated: только SELECT для владельца/администратора по RLS; нет INSERT, UPDATE, DELETE.
- service_role: нет прямого SELECT/INSERT/UPDATE/DELETE на SMM-таблицы. Наличие BYPASSRLS
  не даёт отсутствующий SQL GRANT.
- public: все прямые права отозваны.
- Внутренние функции получают только те табличные права, которые нужны для конкретных
  операций. Ни один API-клиент не получает прямой DML.

RLS-политика чтения использует существующую защищённую роль из public.profiles.role
и auth.uid(). Для SMM-операций одобрять может только владелец с role='admin'.
Не использовать user_metadata или другие редактируемые пользователем JWT claims
как источник полномочий. Поля роли должны оставаться защищёнными существующей моделью
доступа проекта.

### Внутренние и публичные функции

- Внутренние функции размещаются в непубличной схеме private, которая не добавляется
  в exposed schemas Supabase Data API.
- Внутренние функции, которым нужен контролируемый DML, принадлежат отдельной роли
  smm_internal NOLOGIN NOINHERIT без BYPASSRLS. У неё нет пароля, API key и клиентского
  способа входа; ей выдаются только минимальные права на четыре SMM-таблицы и чтение
  роли владельца. Политики RLS для smm_internal ограничены этими таблицами.
- Внутренние функции используют SECURITY DEFINER только там, где необходим контролируемый
  доступ к таблицам. У каждой: SET search_path = pg_catalog, pg_temp, полные имена
  объектов public/private, отсутствие динамического SQL из пользовательского ввода.
- Публичные RPC-обёртки находятся в public, используют SECURITY INVOKER и вызывают
  внутреннюю функцию. Каждая обёртка имеет REVOKE EXECUTE FROM PUBLIC/anon и GRANT
  только конкретной роли. В public не создаются широко доступные SECURITY DEFINER API.
- Для уже созданных private-функций выполняется REVOKE EXECUTE FROM PUBLIC и выдача
  минимальных прав нужным ролям. Дополнительно задаётся ALTER DEFAULT PRIVILEGES IN SCHEMA
  private REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, чтобы новые функции не становились
  доступными по умолчанию.
- Создание/изменение/одобрение/claim/finish выполняются только функциями; прямые DML
  права API-ролей на таблицы остаются отозванными.
- Каждая owner-функция сама проверяет auth.uid() и существующую защищённую роль admin.
  Нельзя считать имя вызываемой функции или сам факт authenticated достаточным доказательством
  полномочий.

Официальные ориентиры:
- Supabase API keys: https://supabase.com/docs/guides/getting-started/api-keys
- Supabase RLS: https://supabase.com/docs/guides/database/postgres/row-level-security
- Supabase PostgreSQL roles: https://supabase.com/docs/guides/database/postgres/roles
- PostgreSQL 17 binary string functions: https://www.postgresql.org/docs/17/functions-binarystring.html
- PostgreSQL 17 function security: https://www.postgresql.org/docs/17/perm-functions.html

### Контракт функций

Внутренние реализации находятся в private; публичные SECURITY INVOKER-обёртки доступны
только соответствующей роли.

| Публичная операция | Роль | Поведение |
|---|---|---|
| smm_check_draft_rate_limit(token_hash, window_seconds, max_requests) | service_role | атомарно ограничить частоту по SHA-256 fingerprint токена; вернуть boolean |
| smm_create_material(slug, title, brief, sources) | service_role | создать smm_materials со status=draft; вернуть UUID |
| smm_create_post(material_id, platform, payload_canonical, scheduled_at) | service_role | проверить адресата/схему, вычислить payload_hash и idempotency_key, создать draft; вернуть UUID |
| smm_update_draft(post_id, payload_canonical, scheduled_at) | service_role | обновить только status=draft и пересчитать производные значения; вернуть тот же UUID |
| smm_list_owner_drafts() | authenticated | только owner/admin: вернуть максимум 100 черновиков для интерфейса проверки; не принимать user_id |
| smm_approve_post(post_id) | authenticated | проверить auth.uid() и profiles.role=admin; одобрить уже сохранённый payload без параметра нового содержимого |
| smm_claim_post(run_id, platform, lease_seconds) | service_role | атомарно вернуть SETOF (0 или 1 row) с id, run_id, status, platform, scheduled_at, payload_canonical, payload_hash для одной одобренной и наступившей публикации |
| smm_release_claim(post_id, run_id) | service_role | только для совпавшего lease и status=claimed: вернуть post в approved, очистить lease, вернуть boolean; sending не менять |
| smm_start_sending(post_id, run_id, lease_seconds) | service_role | claimed → sending только владельцем незавершённого lease; вернуть boolean |
| smm_finish_published(post_id, run_id, external_id, external_url, response_hash) | service_role | записать внешний ID, ссылку и безопасный hash receipt; вернуть boolean |
| smm_finish_failed(post_id, run_id, error_code, known_unsent) | service_role | failed только если known_unsent=true и запрос заведомо не мог быть отправлен; вернуть boolean |
| smm_mark_unknown(post_id, run_id, reason) | service_role | отметить sending как unknown при неоднозначном внешнем результате; вернуть boolean |
| smm_recover_expired_leases() | service_role | expired claimed → approved; expired sending → unknown; вернуть количество обработанных leases |
| smm_resolve_unknown_published(...) | authenticated | владелец подтверждает найденную публикацию |
| smm_authorize_retry(post_id) | authenticated | владелец явно разрешает повтор при доказанном отсутствии публикации |
| smm_resolve_unknown_cancelled(post_id) | authenticated | владелец отменяет неопределённую публикацию |



### Telegram publisher runner (код PR #128, публикация выключена)

- Скрипт scripts/smm/publish-telegram.mjs обрабатывает не более одной задачи за запуск.
  Он вызывает восстановление lease, атомарно claims одну наступившую одобренную
  Telegram-публикацию, сверяет run_id/status/platform, canonical JSON и payload_hash,
  числовой chat_id с allowlist, schedule и параметры.
- До перехода в sending он скачивает изображение из приватного bucket smm, созданного миграцией SMM-очереди,
  сначала проверяет объявленный Blob size, затем фактический размер и SHA-256 байтов.
  Допускаются только JPEG/PNG. Для первого этапа поддерживается текст или один image;
  произвольные attachments отклоняются как known-unsent, а не игнорируются.
- Только после preflight runner вызывает smm_start_sending. Если transition RPC
  вернул false, отправка не начинается; claim освобождается. Если ответ transition
  потерян, runner тоже не отправляет сообщение: lease recovery различит claimed и
  sending, последнее безопасно станет unknown.
- В Telegram вызывается только sendMessage или sendPhoto. На успехе сохраняются
  external_id, внешний URL (если есть username канала) и hash безопасного receipt.
  Токен Bot API находится в URL по требованиям Telegram, поэтому URL и сырые ошибки
  никогда не логируются.
- Однозначный 4xx отказ — failed/known-unsent; timeout, network error, 5xx,
  invalid receipt и ошибка сохранения успешного receipt — unknown. Ни один исход
  не запускает автоматический повтор отправки. Unknown требует ручного решения
  владельца.
- GitHub Actions workflow smm-telegram-publish.yml запускается по расписанию каждые
  5 минут или вручную с отдельным подтверждением, но выполняет задачу только на main,
  в environment smm-production и при Repository Variable
  SMM_TELEGRAM_PUBLISH_ENABLED=true. В workflow нет pull_request trigger; секреты не
  доступны fork/PR workflow. По умолчанию переменная не задана — отправка выключена.
- Требуемые environment secrets: SUPABASE_URL, SUPABASE_SMM_RUNNER_SECRET_KEY,
  TELEGRAM_BOT_TOKEN; Repository/Environment variable: SMM_TELEGRAM_CHAT_ID,
  SMM_TELEGRAM_PUBLISH_ENABLED. Значения не хранятся в репозитории и в этот PR
  не добавляются.
- API Bot Limits для выбранных методов: sendMessage text 1–4096 символов;
  sendPhoto caption 0–1024 символа, photo upload не более 10 MB. Скрипт использует
  link_preview_options, не задаёт parse_mode и не интерпретирует HTML/Markdown.
  Источник: https://core.telegram.org/bots/api#sendmessage и
  https://core.telegram.org/bots/api#sendphoto.

### HTTP-контракт draft ingress (код PR #126, БД ещё не установлена)

Единственный публичный вход агента — POST /api/smm/drafts с заголовком
Authorization: Bearer <SMM_DRAFT_TOKEN>. Поддерживаются только операции:

- create_material: { operation, material: { slug, title, brief, sources } }
- create_post: { operation, materialId, platform, scheduledAt, payload }
- update_draft: { operation, postId, scheduledAt, payload }

Payload содержит ровно platform, addressee, scheduled_at, body, image, attachments и
options. Для Telegram адресат — числовой chat_id, для VK — числовой group_id.
Оба ID должны совпасть с серверным allowlist; username не используется для
маршрутизации. Допускаются только относительные пути в приватном Storage с префиксом
smm/, SHA-256 и размером файла. Сам бинарный файл этот endpoint не принимает:
upload media будет отдельным шагом; runner всё равно обязан перечитать файл и
пересчитать SHA-256 перед отправкой.

Маршрут сам формирует canonical JSON с сортировкой ключей по Unicode code point
и рассчитывает SHA-256 token fingerprint. Хеш payload вычисляет БД из переданной
канонической строки. Endpoint вызывает только smm_check_draft_rate_limit,
smm_create_material, smm_create_post или smm_update_draft. Он не возвращает список
черновиков, не читает их, не меняет статус одобрения и не публикует.

До появления соответствующих RPC-функций и настройки SUPABASE_SMM_SECRET_KEY,
SMM_DRAFT_TOKEN и allowlist endpoint fail-closed и не создаёт записи. Отсутствие
RPC трактуется как storage unavailable (503), без вывода внутренней ошибки.


### Экран владельца и отдельное одобрение (код PR #127, RPC ещё не установлены)

- GET /api/smm/review использует обычную пользовательскую Supabase session. Он вызывает
  только smm_list_owner_drafts() без user_id и возвращает ограниченный предпросмотр:
  название материала, площадку, время, текст и наличие вложений. Storage path, file
  hashes и исходный canonical payload клиенту не передаются.
- POST /api/smm/approve принимает только postId. Он не принимает approved_by,
  user_id, payload, platform, время или текст.
- В обоих RPC сервер БД сам получает auth.uid() из проверенного пользовательского JWT
  и требует profiles.role='admin'. Moderator, service_role и SMM_DRAFT_TOKEN не
  считаются владельцем и не могут одобрить пост через этот путь.
- smm_approve_post повторно проверяет status='draft', связанный material не archived,
  целостность payload/hash и совпадение platform/scheduled_at; одобряет только одну
  версию одной площадки и возвращает тот же post UUID. Если draft изменился после
  предпросмотра, одобрение должно завершиться отказом.
- UI показывает каждую платформу отдельной карточкой и требует отдельного действия
  владельца для каждого post. Групповое approve отсутствует. После успешного RPC
  элемент убирается из списка черновиков.
- Пока RPC не созданы, экран показывает недоступность очереди; он не подменяет ошибку
  пустым списком и не предполагает, что публикация уже включена.

### Создание черновиков

1. Агент обращается к POST /api/smm/drafts с SMM_DRAFT_TOKEN.
2. Маршрут проверяет токен, rate limit, размер запроса, обязательные поля, допустимые
   площадки, схему payload и пути вложений.
3. Маршрут формирует canonical string сам, не доверяя присланному агентом хешу.
4. Серверный Supabase Secret API Key используется только на сервере для вызова
   smm_create_material, smm_create_post или smm_update_draft.
5. smm_update_draft изменяет только записи со status='draft'. Для approved/sending/
   published/unknown/failed/cancelled функция возвращает отказ.
6. В DSH не возвращаются и не логируются Supabase Secret API Key, Telegram/VK токены,
   внутренние RPC-ошибки с секретными фрагментами или данные чужих пользователей.

Путь создания — сначала материал со status=draft, затем отдельная строка smm_posts
для каждой площадки. Один материал может иметь Telegram post и VK post; их payload
и одобрения независимы.

## 5. Машина состояний, lease и неопределённый результат

~~~text
draft → approved → claimed → sending → published
                                  ├──→ failed
                                  └──→ unknown

claimed + lease истёк → approved
sending + lease истёк → unknown

unknown → published       (владелец нашёл публикацию)
unknown → approved        (владелец доказал отсутствие и явно разрешил повтор)
unknown → cancelled       (владелец отменил)
~~~

- approved → claimed выполняется атомарно через SELECT FOR UPDATE SKIP LOCKED.
  Условие claim: status='approved', approved_by/approved_at не NULL, связанный
  material.status <> 'archived', scheduled_at <= now(), payload_hash совпадает
  с хешем payload_canonical, retry_authorized_by/at заполнены, если это разрешённый повтор.
- claimed означает, что задание получено, но HTTP-запрос к площадке ещё не отправлялся.
  Истечение lease в этом состоянии можно безопасно вернуть в approved.
- sending устанавливается непосредственно перед HTTP-запросом, отдельной функцией,
  проверяющей post_id, run_id и lease_expires_at > now().
- После перехода в sending сетевой таймаут, разрыв соединения или 5xx могут означать,
  что площадка уже приняла запрос. Такой результат всегда unknown, а не failed.
- failed используется только если отправка точно не состоялась: локальная проверка
  payload/адресата/файла не прошла или площадка вернула однозначный отказ до принятия.
  Не выполнять слепой повтор failed без отдельной логики и решения владельца.
- unknown не возвращается в очередь автоматически. Владелец выбирает published,
  authorize_retry или cancelled; если доказательств нет, запись остаётся unknown.

### Атомарный claim

Функция блокирует одну подходящую строку через FOR UPDATE SKIP LOCKED и переводит
её в claimed в одной транзакции. Два параллельных раннера не получают одну публикацию.
В claim дополнительно сверяются одобрение конкретного smm_posts, статус материала,
platform, расписание, retry authorization и hash.

### Восстановление lease

Для claimed функция восстановления до очистки run_id сохраняет исходные id и run_id
из CTE expired, переводит строки в approved, очищает lease и добавляет запись аудита
в smm_attempts с исходным run_id.

Для sending истёкший lease переводит строку в unknown и добавляет запись аудита.
Автоматического повтора нет. Функция запускается cron из публикационного workflow
или отдельного защищённого расписания; параллельные восстановления защищены блокировкой
строк и ограничением concurrency.

### Разбор unknown

- Публикация найдена: владелец сохраняет external_id/post_url, статус становится published.
- Подтверждено, что публикации не было: владелец вызывает smm_authorize_retry;
  сохраняются retry_authorized_by и retry_authorized_at, статус возвращается в approved.
  Следующий claim требует непустые поля разрешения.
- Невозможно установить результат: оставить unknown или отменить. Автоматический
  переход unknown → approved запрещён.

## 6. Telegram: публикация и подтверждение

Первая автоматизируемая площадка после отдельного теста в закрытом канале.

- sendMessage/sendPhoto возвращают Message с message_id. При успешном ответе runner
  немедленно сохраняет external_id, post_url, дату и запись smm_attempts.
- Ссылка публичного канала формируется как https://t.me/<username>/<message_id>.
  Формат приватного канала https://t.me/c/<internal_id>/<message_id> проверяется
  на тестовом объекте до внедрения.
- Bot API не предоставляет чтение всей истории канала и обычную статистику просмотров.
  Исторические публикации берутся из журнала/сайта; переходы измеряются через UTM
  и аналитику сайта.
- getUpdates или channel_post update могут быть дополнительной квитанцией, но не
  заменяют сохранение прямого ответа sendMessage/sendPhoto. Если результат запроса
  неизвестен, запись остаётся unknown до ручной проверки.
- Токен Telegram Bot API передаётся в URL-пути API по устройству Bot API. Поэтому
  скрипты не выводят полный URL, исключают его из логов ошибок и не сохраняют ответ,
  содержащий секретные фрагменты.

## 7. VK

Автоматизация не включена и не обещается.

Документация wall.post на дату проверки указывает ключ пользователя; ключ сообщества
для этого метода не подтверждён. Implicit Flow отключён. Чтение стены через wall.get
не доказывает право публикации.

Проверка ключа сообщества в закрытой тестовой группе — отдельный write-тест wall.post
и требует отдельного разрешения владельца. При отказе VK автоматизация остаётся
ручной. Не использовать неофициальные OAuth-обходы или чужие пользовательские токены.

partnerStats — отдельная проба доступности статистики, её доступ, параметры и права
не считаются подтверждёнными до успешной read-only проверки. Не заменять её
предположением о доступности stats.get; дата отключения legacy stats.get (7 декабря
2026 по документации, проверенной 3 декабря) требует повторной проверки перед запуском.

## 8. GitHub Actions, секреты и публичный репозиторий

Репозиторий публичный: workflow-логи видны посторонним. Секреты не печатаются;
в выводе только post_id, platform, external_id, статус, run_id и безопасный код ошибки.

Публикационный workflow (будущий PR-4):
- триггеры только schedule и workflow_dispatch;
- обязательно проверяется github.ref == refs/heads/main;
- permissions: contents: read;
- concurrency group smm-publish, cancel-in-progress: false;
- checkout с persist-credentials: false;
- сторонние Actions закрепляются по полному 40-символьному SHA;
- Environment smm-production содержит отдельные секреты runner-компонента и разрешает
  deployments только из main;
- не использовать pull_request, pull_request_target или push для workflow,
  который имеет доступ к публикационным токенам;
- environment reviewers не должны блокировать cron. Решение владельца реализовано
  через одобрение строки smm_posts в БД, а не через публикационный workflow.

GitHub runner получает только необходимые env-переменные в шаге публикации.
Не передавать secret key в шаги, запускающие сторонний код. Никогда не писать в лог
Telegram Bot Token, VK Access Token, Supabase Secret API Key, SMM_DRAFT_TOKEN,
полный URL Bot API, полный текст черновика или содержимое загруженных файлов.

## 9. Read-only пробы API

Фактические методы и коды результата описаны в docs/smm/api-probe.md.
Пробы не публикуют и не изменяют данные. Read-only успех не считается доказательством
права публикации.

## 10. Последовательность реализации

1. PR-1 — архитектура, протокол API-проб и syntax-check workflow.
2. PR-2 — read-only скрипты Telegram/VK; синтаксис проверяется workflow из базы PR-1.
3. Отдельное согласование владельца схемы, модели ролей, grants/RLS и миграции.
4. PR-3 — миграция в тестовой/локальной среде, SQL-тесты ролей, RLS, функций,
   дедупликации, одобрения, lease и восстановления. В production ничего не применять
   до отдельного разрешения.
5. PR-4 — Telegram runner с dry-run по умолчанию, секретами Environment и проверкой
   только approved публикаций.
6. Отдельное разрешение и один тест sendMessage в закрытый тестовый Telegram-канал.
7. PR-5 — квитанции/разбор unknown и отчёт.
8. VK — отдельная ветка работ только при успешном read-only и одобренном write-тесте.

## 11. Открытые решения до миграции

- Проверить точную реализацию non-login роли smm_internal, её RLS-политики и grants
  на PostgreSQL 17 в disposable/local окружении.
- Подтвердить физическую схему хранения media/attachments в приватном Storage bucket,
  лимиты размеров и допустимые MIME-типы.
- Подтвердить существующий admin-предикат через public.profiles.role и auth.uid()
  в SQL-тесте; не полагаться на клиентскую проверку.
- Выбрать срок lease и порог ручного рассмотрения после failed.
- Проверить формат ссылки приватного Telegram-канала тестом.
- Проверить partnerStats по реальному read-only ключу и актуальным параметрам.
- Подтвердить схему и RLS отдельным решением владельца.

До этих решений PR-1 остаётся документацией. Нет таблиц, миграций, RLS, секретов,
API-маршрута, реальных запросов к платформам или публикаций.
