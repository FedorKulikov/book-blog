# SMM-система «Хлеба и букв» — архитектура (вариант A)

Производственная система органического продвижения: подготовка материалов, одобрение
владельцем, публикация из GitHub Actions, проверка результата, аналитика.

**Статус интеграций на 3 декабря 2026.** Telegram подтверждён по официальной
документации. VK **не подтверждён**: `wall.post` документирован для ключа
пользователя, Implicit Flow отключён 25 июня 2024 года, ключ сообщества для этого
метода не указан. До проверки VK остаётся ручным каналом.

## 1. Роли и полномочия

| Роль | Кто | Может | Не может |
|---|---|---|---|
| Автор черновиков | агент, scoped-токен `SMM_DRAFT_TOKEN` | создавать и править `draft` через `/api/smm/drafts` | одобрять, публиковать, видеть ключи Supabase |
| Владелец | владелец, сессия `authenticated` | одобрять payload, разрешать `unknown`, отменять | — |
| Публикатор | раннер, `service_role` | claim → sending → finish, восстановление lease | одобрять, менять текст и поля одобрения |

**Агент не получает ключ Supabase.** У него только узкий токен к сайтовому маршруту,
который умеет единственное: создать или изменить черновик. Маршрут работает на
сервере, ключ `service_role` остаётся в окружении сервера и агенту не выдаётся.

**Поля одобрения неприкосновенны для всех, кроме владельца.** Это обеспечивается
триггером (раздел 5.6), а не соглашением.

## 2. Модель данных

Четыре таблицы в схеме `public`.

```
smm_materials
  id uuid pk, slug text unique not null, title text not null, brief text,
  sources jsonb not null default '[]'::jsonb,
  status text check in ('draft','approved','rejected','archived') default 'draft',
  approved_by uuid, approved_at timestamptz, created_at, updated_at

smm_posts
  id uuid pk,
  material_id uuid not null references public.smm_materials(id) on delete cascade,
  platform text not null check in ('telegram','vk'),
  body text not null,
  payload jsonb not null,
  payload_canonical text not null,     -- канонический JSON, байты которого хешируются
  payload_hash text not null,          -- sha256 этих байтов
  image_path text,
  scheduled_at timestamptz not null,
  status text not null check in ('draft','approved','claimed','sending','published',
                                 'failed','unknown','needs_review','cancelled'),
  approved_by uuid, approved_at timestamptz,
  retry_authorized_by uuid, retry_authorized_at timestamptz,
  run_id text, claimed_at timestamptz, lease_expires_at timestamptz,
  sending_started_at timestamptz, attempts integer not null default 0,
  idempotency_key text not null,
  external_id text, post_url text, last_error text,
  created_at, updated_at,
  unique (material_id, platform),
  unique (idempotency_key),
  unique (platform, payload_hash)

smm_attempts
  id uuid pk, post_id uuid references public.smm_posts(id) on delete cascade,
  run_id text, phase text check in ('claim','sending','finish','recovery'),
  started_at timestamptz, finished_at timestamptz, http_status integer,
  api_error text, outcome text check in ('sent','rejected','timeout','error','recovered')

smm_receipts
  id uuid pk, platform text, external_id text, payload_hash text,
  received_at timestamptz, raw jsonb, unique (platform, external_id)
```

## 3. Канонизация payload и hash

Единый алгоритм для Node.js и PostgreSQL.

**Алгоритм.**
1. Объекты: ключи сортируются по возрастанию кодовой точки Unicode; вложенность
   обрабатывается рекурсивно.
2. Строки: UTF-8 без экранирования не-ASCII — кириллица идёт байтами как есть.
   Экранируются только `"`, `\`, управляющие `< 0x20` (`\b \f \n \r \t`, иначе `\u00XX`).
3. Числа: только целые (`Number.isSafeInteger`). Дробные и `-0` — ошибка канонизации.
4. Массивы: порядок сохраняется как есть.
5. Пробелов между токенами нет; `null` сохраняется.

**Почему не `jsonb::text`.** Postgres нормализует числа и экранирование по-своему,
и это поведение не гарантировано стабильным между версиями. Поэтому каноническую
строку формирует Node и кладёт в `payload_canonical`; Postgres хеширует ровно эти
байты:

```sql
payload_hash = encode(sha256(convert_to(payload_canonical, 'UTF8')), 'hex')
```

Одинаковый SHA-256 на обеих сторонах получается по построению, а не по совпадению
правил сериализации. Проверка в базе дополнительно сверяет, что `payload_hash`
равен хешу от `payload_canonical`, и что `payload` сериализуется в ту же строку
(тест-фикстуры, раздел PR-4).

**Тест-примеры** (одинаковые входы для Node и SQL):

| № | Случай | Ожидание |
|---|---|---|
| 1 | кириллица: `{"body":"Книги для долгих вечеров"}` | одинаковый SHA-256 |
| 2 | кавычки и переводы: `{"body":"«Улисс»\nновый перевод"}` | `\"`, `\n` экранированы |
| 3 | `attachments: []` против отсутствия ключа | разные хеши (это разные payload) |
| 4 | изображение: `image_path` + `image_sha256` | хеш меняется при смене картинки |
| 5 | порядок ключей: `{"a":1,"b":2}` и `{"b":2,"a":1}` | одинаковый SHA-256 |

## 4. Машина состояний, lease и восстановление

```
draft ─approve→ approved ─claim→ claimed ─start_sending→ sending
                  ▲                │                       │
                  │ lease истёк    │                       ├ 2xx → published
                  └────────────────┘                       ├ явный отказ → failed
                                                           └ нет ответа → unknown
unknown ─(владелец)─→ published | approved (с разрешением) | cancelled
```

- `claimed` + истёкший lease → `approved`: запроса не было.
- `sending` + истёкший lease → `unknown`: запрос мог уйти.
- `unknown → approved` автоматически **запрещён**.

### Восстановление просроченных lease

```sql
create or replace function public.smm_recover_expired_leases()
returns table (released_to_approved integer, marked_unknown integer)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare v_approved integer := 0; v_unknown integer := 0;
begin
  -- claimed: отправки не было, безопасно вернуть в очередь
  with expired as (
    select p.id, p.run_id
      from public.smm_posts p
     where p.status = 'claimed' and p.lease_expires_at < now()
     for update of p
  ),
  updated as (
    update public.smm_posts p
       set status = 'approved', run_id = null, lease_expires_at = null, updated_at = now()
      from expired e
     where p.id = e.id
     returning p.id
  ),
  logged as (
    insert into public.smm_attempts (post_id, run_id, phase, outcome, finished_at)
    select e.id, e.run_id, 'recovery', 'recovered', now() from expired e
  )
  select count(*) into v_approved from updated;

  -- sending: запрос мог уйти, только unknown
  with expired as (
    select p.id, p.run_id
      from public.smm_posts p
     where p.status = 'sending' and p.lease_expires_at < now()
     for update of p
  ),
  updated as (
    update public.smm_posts p
       set status = 'unknown', updated_at = now(),
           last_error = coalesce(p.last_error, 'lease expired while sending')
      from expired e
     where p.id = e.id
     returning p.id
  ),
  logged as (
    insert into public.smm_attempts (post_id, run_id, phase, outcome, finished_at)
    select e.id, e.run_id, 'recovery', 'timeout', now() from expired e
  )
  select count(*) into v_unknown from updated;

  return query select v_approved, v_unknown;
end;
$$;
```

Исходный `run_id` берётся из CTE `expired` до обнуления поля — `UPDATE ... RETURNING`
возвращает уже новое значение (NULL), поэтому передавать его оттуда нельзя.

## 5. Функции

### 5.1 Общие правила

`security definer`, `set search_path = pg_catalog, pg_temp` (все объекты `public`
и `private` квалифицированы полностью), `revoke all ... from public`, выдача прав
только нужной роли. Динамического SQL из пользовательских строк нет.

### 5.2 Проверка владельца

```sql
create or replace function private.is_smm_owner(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select 1 from public.profiles p
     where p.id = p_user_id and p.role = 'admin'
  );
$$;
revoke all on function private.is_smm_owner(uuid) from public;
grant execute on function private.is_smm_owner(uuid) to authenticated, service_role;
```

### 5.3 Одобрение — только владелец

```sql
create or replace function public.smm_approve_post(p_post_id uuid, p_payload jsonb)
returns public.smm_posts
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_uid  uuid := auth.uid();
  v_canon text;
  v_post public.smm_posts;
begin
  if v_uid is null then
    raise exception 'approval_requires_authenticated_user' using errcode = '42501';
  end if;
  if not private.is_smm_owner(v_uid) then
    raise exception 'approval_requires_owner' using errcode = '42501';
  end if;

  v_canon := coalesce(p_payload->>'_canonical', '');
  if v_canon = '' then
    raise exception 'payload_canonical_required' using errcode = 'P0001';
  end if;

  perform set_config('smm.approval_in_progress', 'on', true);

  update public.smm_posts p
     set payload = p_payload,
         payload_canonical = v_canon,
         payload_hash = encode(sha256(convert_to(v_canon, 'UTF8')), 'hex'),
         body = coalesce(p_payload->>'body', p.body),
         status = 'approved',
         approved_by = v_uid, approved_at = now(),
         retry_authorized_by = null, retry_authorized_at = null,
         updated_at = now()
   where p.id = p_post_id and p.status in ('draft','needs_review')
   returning * into v_post;

  perform set_config('smm.approval_in_progress', 'off', true);

  if v_post.id is null then
    raise exception 'post_not_approvable' using errcode = 'P0001';
  end if;
  return v_post;
end;
$$;
revoke all on function public.smm_approve_post(uuid, jsonb) from public;
grant execute on function public.smm_approve_post(uuid, jsonb) to authenticated;
```

### 5.4 Черновики — только агентский маршрут

```sql
create or replace function public.smm_upsert_draft(p_post_id uuid, p_patch jsonb)
returns public.smm_posts
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare v_post public.smm_posts;
begin
  update public.smm_posts p
     set body = coalesce(p_patch->>'body', p.body),
         payload = coalesce(p_patch->'payload', p.payload),
         payload_canonical = coalesce(p_patch->>'_canonical', p.payload_canonical),
         payload_hash = encode(
           sha256(convert_to(coalesce(p_patch->>'_canonical', p.payload_canonical), 'UTF8')), 'hex'),
         image_path = coalesce(p_patch->>'image_path', p.image_path),
         scheduled_at = coalesce((p_patch->>'scheduled_at')::timestamptz, p.scheduled_at),
         updated_at = now()
   where p.id = p_post_id and p.status = 'draft'
   returning * into v_post;

  if v_post.id is null then
    raise exception 'draft_only_edit' using errcode = '42501';
  end if;
  return v_post;
end;
$$;
revoke all on function public.smm_upsert_draft(uuid, jsonb) from public;
grant execute on function public.smm_upsert_draft(uuid, jsonb) to service_role;
```

Вызывается только серверным маршрутом `/api/smm/drafts`, который принимает
`Authorization: Bearer <SMM_DRAFT_TOKEN>` и работает с `service_role` на сервере.
Токен хранится в credentials DSH, не в репозитории.

### 5.5 Публикация — только раннер

`public.smm_claim_post(p_run_id, p_platform, p_lease_seconds)` — `for update of p
skip locked`, требует `status='approved'`, `approved_by/at not null`,
`payload_hash = encode(sha256(convert_to(payload_canonical,'UTF8')),'hex')`,
`m.status='approved'`, `scheduled_at <= now()`.

`public.smm_start_sending(p_post_id, p_run_id, p_lease_seconds)` — `claimed → sending`,
только при совпадении `run_id` и неистёкшем lease; иначе NULL, и раннер обязан
остановиться.

`public.smm_finish_published(...)`, `public.smm_finish_failed(..., p_known_unsent)`,
`public.smm_mark_unknown(...)` — все из `sending`.

Права: `revoke from public`, `grant to service_role` — и никому больше.

### 5.6 Триггер на поля одобрения

```sql
create or replace function private.smm_guard_approval_fields()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if (new.approved_by is distinct from old.approved_by
      or new.approved_at is distinct from old.approved_at
      or new.retry_authorized_by is distinct from old.retry_authorized_by
      or new.retry_authorized_at is distinct from old.retry_authorized_at)
     and coalesce(current_setting('smm.approval_in_progress', true), '') <> 'on'
  then
    raise exception 'approval_fields_are_owner_only' using errcode = '42501';
  end if;
  return new;
end;
$$;
```

Триггер вешается на `public.smm_posts` перед UPDATE. Ни раннер, ни черновиковый
маршрут не могут записать `approved_*` и `retry_authorized_*`.

## 6. Ручное разрешение `unknown`

Автоматических переходов нет. Владелец проверяет канал и выбирает один из трёх исходов:

| Исход | Функция | Результат |
|---|---|---|
| Публикация есть | `smm_resolve_unknown_published(post_id, external_id, post_url)` | `published` |
| Публикации нет, разрешён повтор | `smm_authorize_retry(post_id)` | `approved` + `retry_authorized_by/at`; claim требует разрешения |
| Отменяем | `smm_resolve_unknown_cancelled(post_id)` | `cancelled` |

Все три — `status='unknown'` на входе, `auth.uid()` + `private.is_smm_owner`,
`grant execute ... to authenticated` и никому больше.

## 7. Telegram: публикация и подтверждение

- `sendMessage`/`sendPhoto` возвращают `message_id` — из ответа сразу пишем
  `external_id`, `post_url`, строку в `smm_attempts` (`outcome='sent'`).
- Ссылка: публичный канал `https://t.me/<username>/<message_id>`, приватный —
  `https://t.me/c/<internal>/<message_id>`; формат подтверждается в тестовом канале.
- `getUpdates` — только разбор `unknown` в окне 30 минут, не основной механизм.
- Историю канала бот не видит.

## 8. VK

Автоматизация не включена. Проверка — `docs/smm/api-probe.md`, публикационный тест
выполняется только с отдельного разрешения владельца.

## 9. Триггеры, секреты, публичный репозиторий

- Workflow публикации: только `schedule` и `workflow_dispatch`; ни `pull_request`,
  ни `pull_request_target`, ни `push`.
- `permissions: contents: read`, `persist-credentials: false`, сторонние actions по SHA,
  `concurrency` без пересечений.
- Секреты — в Environment `smm-production`; `::add-mask::`; в логах только id и коды.

## 10. Порядок работ

PR-1 документация → PR-2 read-only проверки → PR-3 миграция (после согласия) →
PR-4 публикация Telegram (dry-run) → PR-5 квитанции → PR-6 VK при успехе проверки.

## 11. Открытые решения

1. Схема и RLS — ждут согласия.
2. Порог авто-возврата после `failed` — подтвердить.
3. Формат ссылки приватного канала — подтвердить тестом.
4. Судьба VK — после проверки.