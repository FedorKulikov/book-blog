-- 20261221_smm_queue.sql
--
-- SMM storage, owner approval, lease-safe queue and private media bucket.
-- This migration creates schema objects only; it inserts no SMM business rows.
-- Re-runnable: tables/indexes/policies/functions are guarded or replaced.
--
-- Internal SECURITY DEFINER functions are owned by smm_internal (NOLOGIN,
-- NOINHERIT, NOBYPASSRLS). That role has only narrow privileges on the four
-- SMM tables. The profile-role predicate is a private postgres-owned helper,
-- callable only by smm_internal; it does not change public.profiles or its ACL/RLS.
--
-- PostgreSQL 17 provides pg_catalog.sha256(bytea), so no extension is needed.

begin;

-- ---------------------------------------------------------------------------
-- 1. Dedicated, non-login executor role and private admin predicate
-- ---------------------------------------------------------------------------

do $role$
declare
  v_role_oid oid;
  v_role_comment text;
begin
  select internal_role.oid,
         pg_catalog.shobj_description(internal_role.oid, 'pg_authid')
    into v_role_oid, v_role_comment
    from pg_catalog.pg_authid as internal_role
   where internal_role.rolname = 'smm_internal';

  if v_role_oid is null then
    execute 'create role smm_internal nologin noinherit nobypassrls';
    select internal_role.oid
      into v_role_oid
      from pg_catalog.pg_authid as internal_role
     where internal_role.rolname = 'smm_internal';
    execute 'comment on role smm_internal is ''Managed by supabase/migrations/20261221_smm_queue.sql''';
  elsif v_role_comment is distinct from 'Managed by supabase/migrations/20261221_smm_queue.sql' then
    raise exception 'Role smm_internal already exists and is not owned by this migration';
  end if;
end;
$role$;

alter role smm_internal
  nosuperuser nocreatedb nocreaterole noinherit nologin noreplication nobypassrls
  password null;

do $role_membership$
begin
  if exists (
    select 1
      from pg_catalog.pg_auth_members as membership
     where membership.member = (
       select smm_role.oid from pg_catalog.pg_authid as smm_role
        where smm_role.rolname = 'smm_internal'
     )
        or membership.roleid = (
       select smm_role.oid from pg_catalog.pg_authid as smm_role
        where smm_role.rolname = 'smm_internal'
     )
  ) then
    raise exception 'smm_internal must not have role memberships or members';
  end if;
end;
$role_membership$;

create schema if not exists private;

revoke all on schema private from smm_internal;
revoke all on schema public from smm_internal;
revoke all on schema auth from smm_internal;
grant usage on schema private to smm_internal;
grant usage on schema public to smm_internal;
grant usage on schema auth to smm_internal;
grant execute on function auth.uid() to smm_internal;

create or replace function private.smm_is_admin(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $function$
  select p_user_id is not null
     and exists (
       select 1
         from public.profiles as profile
        where profile.id = p_user_id
          and profile.role = 'admin'
     );
$function$;

comment on function private.smm_is_admin(uuid) is
  'Private SMM authorization predicate. Reads only profiles.role; callable only by smm_internal.';

revoke all on function private.smm_is_admin(uuid)
  from public, anon, authenticated, service_role, smm_internal;
grant execute on function private.smm_is_admin(uuid) to smm_internal;

-- Public RLS helper has no user-id argument: it can reveal only whether the
-- current authenticated user is the site owner. Policies below use this helper.
create or replace function public.smm_is_current_user_admin()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $function$
  select auth.uid() is not null
     and private.smm_is_admin(auth.uid());
$function$;

comment on function public.smm_is_current_user_admin() is
  'Returns true only for the current authenticated user whose protected profiles.role is admin; used by SMM RLS.';

-- ---------------------------------------------------------------------------
-- 2. Four SMM tables
-- ---------------------------------------------------------------------------

create table if not exists public.smm_materials (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  slug text not null unique,
  title text not null,
  brief text,
  sources jsonb not null default '[]'::jsonb,
  status text not null default 'draft',
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint smm_materials_slug_check
    check (
      pg_catalog.char_length(slug) between 1 and 120
      and slug ~ '^[a-z0-9]([a-z0-9-]{0,118}[a-z0-9])?$'
    ),
  constraint smm_materials_title_check
    check (pg_catalog.char_length(title) between 3 and 160),
  constraint smm_materials_brief_check
    check (brief is null or pg_catalog.char_length(brief) <= 2000),
  constraint smm_materials_sources_check
    check (
      pg_catalog.jsonb_typeof(sources) = 'array'
      and pg_catalog.jsonb_array_length(sources) <= 20
    ),
  constraint smm_materials_status_check
    check (status in ('draft', 'archived'))
);

create table if not exists public.smm_posts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  material_id uuid not null
    references public.smm_materials(id) on delete restrict,
  platform text not null,
  scheduled_at timestamptz not null,
  payload_canonical text not null,
  payload_hash text not null,
  status text not null default 'draft',
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  retry_authorized_by uuid references auth.users(id) on delete set null,
  retry_authorized_at timestamptz,
  idempotency_key text not null,
  run_id text,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  sending_started_at timestamptz,
  attempts integer not null default 0,
  external_id text,
  post_url text,
  last_error text,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint smm_posts_platform_check
    check (platform in ('telegram', 'vk')),
  constraint smm_posts_status_check
    check (status in (
      'draft', 'approved', 'claimed', 'sending',
      'published', 'failed', 'unknown', 'cancelled'
    )),
  constraint smm_posts_payload_hash_format_check
    check (payload_hash ~ '^[a-f0-9]{64}$'),
  constraint smm_posts_payload_hash_check
    check (
      payload_hash = pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(payload_canonical, 'UTF8')
        ),
        'hex'
      )
    ),
  constraint smm_posts_payload_json_check
    check (pg_catalog.jsonb_typeof(payload_canonical::jsonb) = 'object'),
  constraint smm_posts_payload_platform_check
    check ((payload_canonical::jsonb ->> 'platform') = platform),
  constraint smm_posts_payload_schedule_check
    check (
      payload_canonical::jsonb ? 'scheduled_at'
      and (payload_canonical::jsonb ->> 'scheduled_at') is not null
      and (payload_canonical::jsonb ->> 'scheduled_at')::timestamptz = scheduled_at
    ),
  constraint smm_posts_attempts_check
    check (attempts >= 0),
  constraint smm_posts_approval_pair_check
    check (approved_by is null or approved_at is not null),
  constraint smm_posts_retry_pair_check
    check (retry_authorized_by is null or retry_authorized_at is not null),
  constraint smm_posts_lease_state_check
    check (
      (status in ('claimed', 'sending')
        and run_id is not null
        and claimed_at is not null
        and lease_expires_at is not null)
      or
      (status not in ('claimed', 'sending')
        and claimed_at is null
        and lease_expires_at is null)
    ),
  constraint smm_posts_sending_time_check
    check (status <> 'sending' or sending_started_at is not null),
  constraint smm_posts_published_receipt_check
    check (status <> 'published' or external_id is not null),
  constraint smm_posts_idempotency_key_unique
    unique (idempotency_key),
  constraint smm_posts_material_platform_unique
    unique (material_id, platform),
  constraint smm_posts_platform_payload_hash_unique
    unique (platform, payload_hash)
);

create table if not exists public.smm_attempts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  post_id uuid references public.smm_posts(id),
  run_id text,
  phase text not null,
  token_hash text,
  started_at timestamptz not null default pg_catalog.clock_timestamp(),
  finished_at timestamptz,
  http_status integer,
  api_error text,
  outcome text,
  constraint smm_attempts_phase_check
    check (phase in ('draft_rate_limit', 'claim', 'sending', 'finish', 'recovery')),
  constraint smm_attempts_token_hash_check
    check (token_hash is null or token_hash ~ '^[a-f0-9]{64}$'),
  constraint smm_attempts_scope_check
    check (
      (phase = 'draft_rate_limit' and post_id is null and token_hash is not null)
      or
      (phase <> 'draft_rate_limit' and post_id is not null and token_hash is null)
    ),
  constraint smm_attempts_finished_check
    check (finished_at is null or finished_at >= started_at)
);

create table if not exists public.smm_receipts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  platform text not null,
  external_id text not null,
  payload_hash text,
  received_at timestamptz not null default pg_catalog.clock_timestamp(),
  raw jsonb,
  constraint smm_receipts_platform_check
    check (platform in ('telegram', 'vk')),
  constraint smm_receipts_payload_hash_check
    check (payload_hash is null or payload_hash ~ '^[a-f0-9]{64}$'),
  constraint smm_receipts_platform_external_id_unique
    unique (platform, external_id)
);

create unique index if not exists smm_posts_platform_external_id_uidx
  on public.smm_posts (platform, external_id)
  where external_id is not null;

create index if not exists smm_posts_queue_idx
  on public.smm_posts (platform, status, scheduled_at, created_at);

create index if not exists smm_posts_lease_idx
  on public.smm_posts (lease_expires_at)
  where status in ('claimed', 'sending');

create index if not exists smm_attempts_rate_limit_idx
  on public.smm_attempts (token_hash, started_at desc)
  where phase = 'draft_rate_limit';

create index if not exists smm_attempts_post_audit_idx
  on public.smm_attempts (post_id, started_at desc)
  where post_id is not null;

-- If a partially-created table predates this migration, add missing essential
-- constraints without relying on unsupported ADD CONSTRAINT IF NOT EXISTS syntax.
do $constraints$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'public.smm_posts'::regclass
       and conname = 'smm_posts_idempotency_key_format_check'
  ) then
    alter table public.smm_posts
      add constraint smm_posts_idempotency_key_format_check
      check (idempotency_key ~ '^[a-f0-9]{64}$');
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'public.smm_posts'::regclass
       and conname = 'smm_posts_idempotency_key_unique'
  ) then
    alter table public.smm_posts
      add constraint smm_posts_idempotency_key_unique
      unique (idempotency_key);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'public.smm_posts'::regclass
       and conname = 'smm_posts_material_platform_unique'
  ) then
    alter table public.smm_posts
      add constraint smm_posts_material_platform_unique
      unique (material_id, platform);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'public.smm_posts'::regclass
       and conname = 'smm_posts_platform_payload_hash_unique'
  ) then
    alter table public.smm_posts
      add constraint smm_posts_platform_payload_hash_unique
      unique (platform, payload_hash);
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
     where conrelid = 'public.smm_posts'::regclass
       and conname = 'smm_posts_payload_hash_check'
  ) then
    alter table public.smm_posts
      add constraint smm_posts_payload_hash_check
      check (
        payload_hash = pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(payload_canonical, 'UTF8')
          ),
          'hex'
        )
      );
  end if;
end;
$constraints$;

-- ---------------------------------------------------------------------------
-- 3. RLS and direct table privileges
-- ---------------------------------------------------------------------------

alter table public.smm_materials enable row level security;
alter table public.smm_posts enable row level security;
alter table public.smm_attempts enable row level security;
alter table public.smm_receipts enable row level security;

-- Exactly one RLS policy per SMM table combines two narrow paths:
-- 1) smm_internal may perform only the DML granted below;
-- 2) authenticated may SELECT only when the current user's protected role is admin.
-- WITH CHECK prevents authenticated inserts/updates even if a future table grant
-- is accidentally widened. The table ACL remains the primary DML boundary.
drop policy if exists smm_materials_internal_all on public.smm_materials;
drop policy if exists smm_materials_owner_select on public.smm_materials;
drop policy if exists smm_materials_owner_and_internal on public.smm_materials;
create policy smm_materials_owner_and_internal
  on public.smm_materials
  for all to smm_internal, authenticated
  using (
    case
      when current_user = 'smm_internal' then true
      when current_user = 'authenticated' then public.smm_is_current_user_admin()
      else false
    end
  )
  with check (current_user = 'smm_internal');

drop policy if exists smm_posts_internal_all on public.smm_posts;
drop policy if exists smm_posts_owner_select on public.smm_posts;
drop policy if exists smm_posts_owner_and_internal on public.smm_posts;
create policy smm_posts_owner_and_internal
  on public.smm_posts
  for all to smm_internal, authenticated
  using (
    case
      when current_user = 'smm_internal' then true
      when current_user = 'authenticated' then public.smm_is_current_user_admin()
      else false
    end
  )
  with check (current_user = 'smm_internal');

drop policy if exists smm_attempts_internal_all on public.smm_attempts;
drop policy if exists smm_attempts_owner_select on public.smm_attempts;
drop policy if exists smm_attempts_owner_and_internal on public.smm_attempts;
create policy smm_attempts_owner_and_internal
  on public.smm_attempts
  for all to smm_internal, authenticated
  using (
    case
      when current_user = 'smm_internal' then true
      when current_user = 'authenticated' then public.smm_is_current_user_admin()
      else false
    end
  )
  with check (current_user = 'smm_internal');

drop policy if exists smm_receipts_internal_all on public.smm_receipts;
drop policy if exists smm_receipts_owner_select on public.smm_receipts;
drop policy if exists smm_receipts_owner_and_internal on public.smm_receipts;
create policy smm_receipts_owner_and_internal
  on public.smm_receipts
  for all to smm_internal, authenticated
  using (
    case
      when current_user = 'smm_internal' then true
      when current_user = 'authenticated' then public.smm_is_current_user_admin()
      else false
    end
  )
  with check (current_user = 'smm_internal');

revoke all privileges on table public.smm_materials
  from public, anon, authenticated, service_role;
revoke all privileges on table public.smm_posts
  from public, anon, authenticated, service_role;
revoke all privileges on table public.smm_attempts
  from public, anon, authenticated, service_role;
revoke all privileges on table public.smm_receipts
  from public, anon, authenticated, service_role;

grant select on table public.smm_materials to authenticated;
grant select on table public.smm_posts to authenticated;
grant select on table public.smm_attempts to authenticated;
grant select on table public.smm_receipts to authenticated;

revoke all privileges on table public.smm_materials from smm_internal;
revoke all privileges on table public.smm_posts from smm_internal;
revoke all privileges on table public.smm_attempts from smm_internal;
revoke all privileges on table public.smm_receipts from smm_internal;

grant select, insert, update on table public.smm_materials to smm_internal;
grant select, insert, update on table public.smm_posts to smm_internal;
grant select, insert, delete on table public.smm_attempts to smm_internal;
grant select, insert on table public.smm_receipts to smm_internal;

-- ---------------------------------------------------------------------------
-- 4. Internal helpers: strict payload validation and deterministic key
-- ---------------------------------------------------------------------------

create or replace function private.smm_validate_payload(
  p_platform text,
  p_payload_canonical text,
  p_scheduled_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_payload jsonb;
  v_addressee jsonb;
  v_body text;
  v_chat_number numeric;
  v_key_count integer;
  v_payload_scheduled_at timestamptz;
begin
  if p_platform is null
     or p_platform not in ('telegram', 'vk')
     or p_payload_canonical is null
     or pg_catalog.octet_length(p_payload_canonical) > 65536
     or p_scheduled_at is null then
    raise exception 'SMM payload is invalid'
      using errcode = '22023';
  end if;

  begin
    v_payload := p_payload_canonical::jsonb;
  exception
    when others then
      raise exception 'SMM payload is not valid JSON'
        using errcode = '22023';
  end;

  if pg_catalog.jsonb_typeof(v_payload) is distinct from 'object' then
    raise exception 'SMM payload must be a JSON object'
      using errcode = '22023';
  end if;

  select pg_catalog.count(*)::integer
    into v_key_count
    from pg_catalog.jsonb_object_keys(v_payload);

  if v_key_count <> 7
     or not (v_payload ?& array[
       'platform', 'addressee', 'scheduled_at', 'body',
       'image', 'attachments', 'options'
     ]::text[])
     or (v_payload ->> 'platform') is distinct from p_platform
     or pg_catalog.jsonb_typeof(v_payload -> 'addressee') <> 'object'
     or pg_catalog.jsonb_typeof(v_payload -> 'scheduled_at') <> 'string'
     or pg_catalog.jsonb_typeof(v_payload -> 'body') <> 'string'
     or pg_catalog.jsonb_typeof(v_payload -> 'attachments') <> 'array'
     or pg_catalog.jsonb_typeof(v_payload -> 'options') <> 'object'
     or (
       v_payload -> 'image' <> 'null'::jsonb
       and pg_catalog.jsonb_typeof(v_payload -> 'image') <> 'object'
     ) then
    raise exception 'SMM payload has an invalid shape'
      using errcode = '22023';
  end if;

  begin
    v_payload_scheduled_at := (v_payload ->> 'scheduled_at')::timestamptz;
  exception
    when others then
      raise exception 'SMM payload schedule is invalid'
        using errcode = '22023';
  end;

  if v_payload_scheduled_at is distinct from p_scheduled_at then
    raise exception 'SMM payload schedule does not match the queue column'
      using errcode = '22023';
  end if;

  v_body := v_payload ->> 'body';
  if v_body is null
     or pg_catalog.btrim(v_body) = ''
     or pg_catalog.char_length(v_body) > 16000 then
    raise exception 'SMM payload body is invalid'
      using errcode = '22023';
  end if;

  v_addressee := v_payload -> 'addressee';
  if p_platform = 'telegram' then
    if pg_catalog.jsonb_typeof(v_addressee -> 'chat_id') <> 'number'
       or coalesce(v_addressee ->> 'chat_id', '') !~ '^-?[0-9]{1,19}$' then
      raise exception 'Telegram payload must contain a numeric chat_id'
        using errcode = '22023';
    end if;
    v_chat_number := (v_addressee ->> 'chat_id')::numeric;
    if v_chat_number = 0 or abs(v_chat_number) > 9007199254740991 then
      raise exception 'Telegram chat_id is outside the safe integer range'
        using errcode = '22023';
    end if;
    if exists (
      select 1
        from pg_catalog.jsonb_object_keys(v_addressee) as key(name)
       where key.name not in ('chat_id', 'chat_username')
    ) then
      raise exception 'Telegram addressee contains unsupported keys'
        using errcode = '22023';
    end if;
  else
    if pg_catalog.jsonb_typeof(v_addressee -> 'group_id') <> 'number'
       or coalesce(v_addressee ->> 'group_id', '') !~ '^[0-9]{1,19}$' then
      raise exception 'VK payload must contain a numeric group_id'
        using errcode = '22023';
    end if;
    v_chat_number := (v_addressee ->> 'group_id')::numeric;
    if v_chat_number <= 0 or v_chat_number > 9007199254740991 then
      raise exception 'VK group_id is outside the safe integer range'
        using errcode = '22023';
    end if;
    if exists (
      select 1
        from pg_catalog.jsonb_object_keys(v_addressee) as key(name)
       where key.name not in ('group_id', 'group_screen_name')
    ) then
      raise exception 'VK addressee contains unsupported keys'
        using errcode = '22023';
    end if;
  end if;

  if pg_catalog.jsonb_array_length(v_payload -> 'attachments') > 10 then
    raise exception 'SMM payload has too many attachments'
      using errcode = '22023';
  end if;
end;
$function$;

create or replace function private.smm_make_idempotency_key(
  p_material_id uuid,
  p_platform text,
  p_payload_hash text
)
returns text
language sql
immutable
security definer
set search_path = pg_catalog, pg_temp
as $function$
  select pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        p_material_id::text || ':' || p_platform || ':' || p_payload_hash,
        'UTF8'
      )
    ),
    'hex'
  );
$function$;

revoke all on function private.smm_validate_payload(text, text, timestamptz)
  from public, anon, authenticated, service_role, smm_internal;
revoke all on function private.smm_make_idempotency_key(uuid, text, text)
  from public, anon, authenticated, service_role, smm_internal;
grant execute on function private.smm_validate_payload(text, text, timestamptz)
  to smm_internal;
grant execute on function private.smm_make_idempotency_key(uuid, text, text)
  to smm_internal;

-- ---------------------------------------------------------------------------
-- 5. Draft ingress RPCs — service_role only
-- ---------------------------------------------------------------------------

create or replace function public.smm_check_draft_rate_limit(
  p_token_hash text,
  p_window_seconds integer,
  p_max_requests integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_count integer;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_token_hash is null
     or p_token_hash !~ '^[a-f0-9]{64}$'
     or p_window_seconds is null
     or p_window_seconds not between 1 and 3600
     or p_max_requests is null
     or p_max_requests not between 1 and 300 then
    raise exception 'Invalid SMM rate-limit arguments'
      using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_token_hash, 0)
  );

  delete from public.smm_attempts
   where phase = 'draft_rate_limit'
     and token_hash = p_token_hash
     and started_at < v_now - pg_catalog.make_interval(secs => p_window_seconds);

  select pg_catalog.count(*)::integer
    into v_count
    from public.smm_attempts
   where phase = 'draft_rate_limit'
     and token_hash = p_token_hash
     and started_at >= v_now - pg_catalog.make_interval(secs => p_window_seconds);

  if v_count >= p_max_requests then
    return false;
  end if;

  insert into public.smm_attempts (
    phase, token_hash, started_at, finished_at, outcome
  )
  values (
    'draft_rate_limit', p_token_hash, v_now, v_now, 'allowed'
  );

  return true;
end;
$function$;

create or replace function public.smm_create_material(
  p_slug text,
  p_title text,
  p_brief text,
  p_sources jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_id uuid;
begin
  if p_slug is null
     or pg_catalog.char_length(p_slug) not between 1 and 120
     or p_slug !~ '^[a-z0-9]([a-z0-9-]{0,118}[a-z0-9])?$'
     or p_title is null
     or pg_catalog.btrim(p_title) = ''
     or pg_catalog.char_length(p_title) not between 3 and 160
     or (p_brief is not null and pg_catalog.char_length(p_brief) > 2000)
     or p_sources is null
     or pg_catalog.jsonb_typeof(p_sources) <> 'array'
     or pg_catalog.jsonb_array_length(p_sources) > 20 then
    raise exception 'Invalid SMM material'
      using errcode = '22023';
  end if;

  insert into public.smm_materials (slug, title, brief, sources, status)
  values (p_slug, p_title, p_brief, p_sources, 'draft')
  returning id into v_id;

  return v_id;
end;
$function$;

create or replace function public.smm_create_post(
  p_material_id uuid,
  p_platform text,
  p_payload_canonical text,
  p_scheduled_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_material_status text;
  v_payload_hash text;
  v_idempotency_key text;
  v_id uuid;
begin
  if p_material_id is null then
    raise exception 'SMM material is required'
      using errcode = '22023';
  end if;

  select material.status
    into v_material_status
    from public.smm_materials as material
   where material.id = p_material_id
   for update;

  if not found or v_material_status <> 'draft' then
    raise exception 'SMM material is missing or archived'
      using errcode = 'P0002';
  end if;

  perform private.smm_validate_payload(
    p_platform, p_payload_canonical, p_scheduled_at
  );

  v_payload_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(p_payload_canonical, 'UTF8')
    ),
    'hex'
  );
  v_idempotency_key := private.smm_make_idempotency_key(
    p_material_id, p_platform, v_payload_hash
  );

  insert into public.smm_posts (
    material_id,
    platform,
    scheduled_at,
    payload_canonical,
    payload_hash,
    status,
    idempotency_key
  )
  values (
    p_material_id,
    p_platform,
    p_scheduled_at,
    p_payload_canonical,
    v_payload_hash,
    'draft',
    v_idempotency_key
  )
  returning id into v_id;

  return v_id;
end;
$function$;

create or replace function public.smm_update_draft(
  p_post_id uuid,
  p_payload_canonical text,
  p_scheduled_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_platform text;
  v_material_id uuid;
  v_payload_hash text;
  v_idempotency_key text;
  v_updated_id uuid;
begin
  select post.platform, post.material_id
    into v_platform, v_material_id
    from public.smm_posts as post
    join public.smm_materials as material
      on material.id = post.material_id
     and material.status = 'draft'
   where post.id = p_post_id
     and post.status = 'draft'
   for update of post;

  if not found then
    raise exception 'SMM draft is missing or no longer editable'
      using errcode = 'P0002';
  end if;

  perform private.smm_validate_payload(
    v_platform, p_payload_canonical, p_scheduled_at
  );

  v_payload_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(p_payload_canonical, 'UTF8')
    ),
    'hex'
  );
  v_idempotency_key := private.smm_make_idempotency_key(
    v_material_id, v_platform, v_payload_hash
  );

  update public.smm_posts
     set payload_canonical = p_payload_canonical,
         payload_hash = v_payload_hash,
         scheduled_at = p_scheduled_at,
         idempotency_key = v_idempotency_key,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_post_id
     and status = 'draft'
  returning id into v_updated_id;

  if v_updated_id is null then
    raise exception 'SMM draft changed while it was being updated'
      using errcode = '40001';
  end if;

  return v_updated_id;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 6. Owner queue and approval — authenticated owner only
-- ---------------------------------------------------------------------------

create or replace function public.smm_list_owner_drafts()
returns table (
  id uuid,
  material_title text,
  platform text,
  scheduled_at timestamptz,
  payload_canonical text,
  payload_hash text
)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Authentication is required for SMM review'
      using errcode = '28000';
  end if;
  if not private.smm_is_admin(v_user_id) then
    raise exception 'Only the site owner may review SMM posts'
      using errcode = '42501';
  end if;

  return query
  select post.id,
         material.title,
         post.platform,
         post.scheduled_at,
         post.payload_canonical,
         post.payload_hash
    from public.smm_posts as post
    join public.smm_materials as material
      on material.id = post.material_id
   where post.status = 'draft'
     and material.status = 'draft'
   order by post.scheduled_at, post.created_at
   limit 100;
end;
$function$;

create or replace function public.smm_approve_post(p_post_id uuid)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_user_id uuid := auth.uid();
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'Authentication is required to approve an SMM post'
      using errcode = '28000';
  end if;
  if not private.smm_is_admin(v_user_id) then
    raise exception 'Only the site owner may approve SMM posts'
      using errcode = '42501';
  end if;

  update public.smm_posts as post
     set status = 'approved',
         approved_by = v_user_id,
         approved_at = pg_catalog.clock_timestamp(),
         updated_at = pg_catalog.clock_timestamp()
    from public.smm_materials as material
   where post.id = p_post_id
     and post.material_id = material.id
     and post.status = 'draft'
     and material.status = 'draft'
     and post.payload_hash = pg_catalog.encode(
       pg_catalog.sha256(
         pg_catalog.convert_to(post.payload_canonical, 'UTF8')
       ),
       'hex'
     )
  returning post.id into v_id;

  if v_id is null then
    raise exception 'SMM post is missing, changed, or not approvable'
      using errcode = '22023';
  end if;

  return v_id;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 7. Publisher lease and attempt lifecycle — service_role only
-- ---------------------------------------------------------------------------

create or replace function public.smm_recover_expired_leases()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_post public.smm_posts%rowtype;
  v_count integer := 0;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  for v_post in
    select post.*
      from public.smm_posts as post
     where post.status in ('claimed', 'sending')
       and post.lease_expires_at is not null
       and post.lease_expires_at <= v_now
     order by post.lease_expires_at, post.id
     for update of post skip locked
  loop
    -- Capture the original run_id in the audit row before clearing the live lease.
    if v_post.status = 'claimed' then
      insert into public.smm_attempts (
        post_id, run_id, phase, started_at, finished_at, outcome
      )
      values (
        v_post.id, v_post.run_id, 'recovery', v_now, v_now,
        'expired_claim_returned_to_approved'
      );

      update public.smm_posts
         set status = 'approved',
             run_id = null,
             claimed_at = null,
             lease_expires_at = null,
             sending_started_at = null,
             updated_at = v_now
       where id = v_post.id
         and status = 'claimed'
         and run_id is not distinct from v_post.run_id;
    else
      insert into public.smm_attempts (
        post_id, run_id, phase, started_at, finished_at, outcome, api_error
      )
      values (
        v_post.id, v_post.run_id, 'recovery', v_now, v_now,
        'expired_sending_marked_unknown',
        'sending_lease_expired'
      );

      update public.smm_posts
         set status = 'unknown',
             run_id = null,
             claimed_at = null,
             lease_expires_at = null,
             last_error = 'sending_lease_expired',
             updated_at = v_now
       where id = v_post.id
         and status = 'sending'
         and run_id is not distinct from v_post.run_id;
    end if;

    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$function$;

create or replace function public.smm_claim_post(
  p_run_id text,
  p_platform text,
  p_lease_seconds integer
)
returns table (
  id uuid,
  run_id text,
  status text,
  platform text,
  scheduled_at timestamptz,
  payload_canonical text,
  payload_hash text
)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_post_id uuid;
  v_post public.smm_posts%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_run_id is null
     or pg_catalog.btrim(p_run_id) = ''
     or pg_catalog.char_length(p_run_id) > 128
     or p_platform is null
     or p_platform not in ('telegram', 'vk')
     or p_lease_seconds is null
     or p_lease_seconds not between 30 and 3600 then
    raise exception 'Invalid SMM claim arguments'
      using errcode = '22023';
  end if;

  select post.id
    into v_post_id
    from public.smm_posts as post
    join public.smm_materials as material
      on material.id = post.material_id
   where post.status = 'approved'
     and post.platform = p_platform
     and post.scheduled_at <= v_now
     and material.status = 'draft'
   order by post.scheduled_at, post.created_at, post.id
   limit 1
   for update of post skip locked;

  if v_post_id is null then
    return;
  end if;

  update public.smm_posts as post
     set status = 'claimed',
         run_id = p_run_id,
         claimed_at = v_now,
         lease_expires_at = v_now + pg_catalog.make_interval(secs => p_lease_seconds),
         sending_started_at = null,
         attempts = post.attempts + 1,
         updated_at = v_now
   where post.id = v_post_id
     and post.status = 'approved'
  returning post.* into v_post;

  if v_post.id is null then
    return;
  end if;

  insert into public.smm_attempts (
    post_id, run_id, phase, started_at, outcome
  )
  values (
    v_post.id, p_run_id, 'claim', v_now, 'claimed'
  );

  return query
  select v_post.id,
         v_post.run_id,
         v_post.status,
         v_post.platform,
         v_post.scheduled_at,
         v_post.payload_canonical,
         v_post.payload_hash;
end;
$function$;

create or replace function public.smm_release_claim(
  p_post_id uuid,
  p_run_id text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_rows integer;
begin
  update public.smm_posts
     set status = 'approved',
         run_id = null,
         claimed_at = null,
         lease_expires_at = null,
         sending_started_at = null,
         updated_at = v_now
   where id = p_post_id
     and status = 'claimed'
     and run_id = p_run_id;

  get diagnostics v_rows = row_count;

  if v_rows = 1 then
    insert into public.smm_attempts (
      post_id, run_id, phase, started_at, finished_at, outcome
    )
    values (
      p_post_id, p_run_id, 'recovery', v_now, v_now, 'claim_released_before_send'
    );
    return true;
  end if;

  return false;
end;
$function$;

create or replace function public.smm_start_sending(
  p_post_id uuid,
  p_run_id text,
  p_lease_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_rows integer;
begin
  if p_lease_seconds is null or p_lease_seconds not between 30 and 3600 then
    raise exception 'Invalid SMM sending lease duration'
      using errcode = '22023';
  end if;

  update public.smm_posts
     set status = 'sending',
         sending_started_at = v_now,
         lease_expires_at = v_now + pg_catalog.make_interval(secs => p_lease_seconds),
         updated_at = v_now
   where id = p_post_id
     and status = 'claimed'
     and run_id = p_run_id
     and lease_expires_at > v_now;

  get diagnostics v_rows = row_count;

  if v_rows = 1 then
    insert into public.smm_attempts (
      post_id, run_id, phase, started_at, outcome
    )
    values (p_post_id, p_run_id, 'sending', v_now, 'sending_started');
    return true;
  end if;

  return false;
end;
$function$;

create or replace function public.smm_finish_published(
  p_post_id uuid,
  p_run_id text,
  p_external_id text,
  p_external_url text,
  p_response_hash text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_post public.smm_posts%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_external_id is null
     or pg_catalog.btrim(p_external_id) = ''
     or pg_catalog.char_length(p_external_id) > 256
     or (p_external_url is not null and pg_catalog.char_length(p_external_url) > 2048)
     or p_response_hash is null
     or p_response_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid SMM publication receipt'
      using errcode = '22023';
  end if;

  select post.*
    into v_post
    from public.smm_posts as post
   where post.id = p_post_id
   for update;

  if not found then
    return false;
  end if;

  -- Retrying only the database finalization with the exact same receipt is safe.
  if v_post.status = 'published'
     and v_post.external_id = p_external_id
     and v_post.payload_hash is not null then
    return true;
  end if;

  if v_post.status <> 'sending' or v_post.run_id is distinct from p_run_id then
    return false;
  end if;

  insert into public.smm_receipts (
    platform, external_id, payload_hash, received_at, raw
  )
  values (
    v_post.platform,
    p_external_id,
    v_post.payload_hash,
    v_now,
    pg_catalog.jsonb_build_object(
      'source', 'publisher',
      'post_id', p_post_id,
      'run_id', p_run_id,
      'response_hash', p_response_hash
    )
  )
  on conflict (platform, external_id) do nothing;

  if exists (
    select 1
      from public.smm_receipts as receipt
     where receipt.platform = v_post.platform
       and receipt.external_id = p_external_id
       and receipt.payload_hash is distinct from v_post.payload_hash
  ) then
    raise exception 'SMM receipt external id is already tied to another payload'
      using errcode = '23505';
  end if;

  update public.smm_posts
     set status = 'published',
         external_id = p_external_id,
         post_url = p_external_url,
         last_error = null,
         run_id = null,
         claimed_at = null,
         lease_expires_at = null,
         updated_at = v_now
   where id = p_post_id
     and status = 'sending'
     and run_id = p_run_id;

  insert into public.smm_attempts (
    post_id, run_id, phase, started_at, finished_at, outcome
  )
  values (
    p_post_id, p_run_id, 'finish', v_now, v_now, 'published'
  );

  return true;
end;
$function$;

create or replace function public.smm_finish_failed(
  p_post_id uuid,
  p_run_id text,
  p_error_code text,
  p_known_unsent boolean
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_rows integer;
begin
  if p_known_unsent is distinct from true then
    raise exception 'A post may be marked failed only when it is known not to have been sent'
      using errcode = '22023';
  end if;

  if p_error_code is null
     or p_error_code !~ '^[a-z0-9_:-]{1,96}$' then
    raise exception 'Invalid SMM error code'
      using errcode = '22023';
  end if;

  update public.smm_posts
     set status = 'failed',
         last_error = p_error_code,
         run_id = null,
         claimed_at = null,
         lease_expires_at = null,
         updated_at = v_now
   where id = p_post_id
     and status in ('claimed', 'sending')
     and run_id = p_run_id;

  get diagnostics v_rows = row_count;

  if v_rows = 1 then
    insert into public.smm_attempts (
      post_id, run_id, phase, started_at, finished_at, outcome, api_error
    )
    values (
      p_post_id, p_run_id, 'finish', v_now, v_now, 'failed_known_unsent', p_error_code
    );
    return true;
  end if;

  return false;
end;
$function$;

create or replace function public.smm_mark_unknown(
  p_post_id uuid,
  p_run_id text,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_rows integer;
  v_reason text := coalesce(nullif(pg_catalog.left(p_reason, 96), ''), 'external_result_unknown');
begin
  update public.smm_posts
     set status = 'unknown',
         last_error = v_reason,
         run_id = null,
         claimed_at = null,
         lease_expires_at = null,
         updated_at = v_now
   where id = p_post_id
     and status = 'sending'
     and run_id = p_run_id;

  get diagnostics v_rows = row_count;

  if v_rows = 1 then
    insert into public.smm_attempts (
      post_id, run_id, phase, started_at, finished_at, outcome, api_error
    )
    values (
      p_post_id, p_run_id, 'finish', v_now, v_now, 'unknown', v_reason
    );
    return true;
  end if;

  return false;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 8. Owner-only manual resolution of unknown results
-- ---------------------------------------------------------------------------

create or replace function public.smm_resolve_unknown_published(
  p_post_id uuid,
  p_external_id text,
  p_external_url text,
  p_response_hash text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_user_id uuid := auth.uid();
  v_post public.smm_posts%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if v_user_id is null then
    raise exception 'Authentication is required to resolve an SMM post'
      using errcode = '28000';
  end if;
  if not private.smm_is_admin(v_user_id) then
    raise exception 'Only the site owner may resolve an unknown SMM post'
      using errcode = '42501';
  end if;
  if p_external_id is null
     or pg_catalog.btrim(p_external_id) = ''
     or pg_catalog.char_length(p_external_id) > 256
     or (p_external_url is not null and pg_catalog.char_length(p_external_url) > 2048)
     or p_response_hash is null
     or p_response_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid manual SMM receipt'
      using errcode = '22023';
  end if;

  select post.*
    into v_post
    from public.smm_posts as post
   where post.id = p_post_id
     and post.status = 'unknown'
   for update;

  if not found then
    return false;
  end if;

  insert into public.smm_receipts (
    platform, external_id, payload_hash, received_at, raw
  )
  values (
    v_post.platform,
    p_external_id,
    v_post.payload_hash,
    v_now,
    pg_catalog.jsonb_build_object(
      'source', 'owner_manual_resolution',
      'post_id', p_post_id,
      'resolved_by', v_user_id,
      'response_hash', p_response_hash
    )
  )
  on conflict (platform, external_id) do nothing;

  if exists (
    select 1
      from public.smm_receipts as receipt
     where receipt.platform = v_post.platform
       and receipt.external_id = p_external_id
       and receipt.payload_hash is distinct from v_post.payload_hash
  ) then
    raise exception 'SMM receipt external id is already tied to another payload'
      using errcode = '23505';
  end if;

  update public.smm_posts
     set status = 'published',
         external_id = p_external_id,
         post_url = p_external_url,
         last_error = null,
         updated_at = v_now
   where id = p_post_id
     and status = 'unknown';

  insert into public.smm_attempts (
    post_id, phase, started_at, finished_at, outcome
  )
  values (p_post_id, 'recovery', v_now, v_now, 'owner_resolved_published');

  return true;
end;
$function$;

create or replace function public.smm_authorize_retry(p_post_id uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_user_id uuid := auth.uid();
  v_post public.smm_posts%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if v_user_id is null then
    raise exception 'Authentication is required to retry an SMM post'
      using errcode = '28000';
  end if;
  if not private.smm_is_admin(v_user_id) then
    raise exception 'Only the site owner may authorize an SMM retry'
      using errcode = '42501';
  end if;

  select post.*
    into v_post
    from public.smm_posts as post
   where post.id = p_post_id
     and post.status = 'unknown'
   for update;

  if not found then
    return false;
  end if;

  if exists (
    select 1
      from public.smm_receipts as receipt
     where receipt.platform = v_post.platform
       and receipt.payload_hash = v_post.payload_hash
  ) then
    raise exception 'A receipt already exists for this platform and payload; retry is not authorized'
      using errcode = '22023';
  end if;

  update public.smm_posts
     set status = 'approved',
         retry_authorized_by = v_user_id,
         retry_authorized_at = v_now,
         last_error = null,
         run_id = null,
         claimed_at = null,
         lease_expires_at = null,
         sending_started_at = null,
         updated_at = v_now
   where id = p_post_id
     and status = 'unknown';

  insert into public.smm_attempts (
    post_id, phase, started_at, finished_at, outcome
  )
  values (p_post_id, 'recovery', v_now, v_now, 'owner_authorized_retry');

  return true;
end;
$function$;

create or replace function public.smm_resolve_unknown_cancelled(p_post_id uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $function$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_rows integer;
begin
  if v_user_id is null then
    raise exception 'Authentication is required to cancel an unknown SMM post'
      using errcode = '28000';
  end if;
  if not private.smm_is_admin(v_user_id) then
    raise exception 'Only the site owner may cancel an unknown SMM post'
      using errcode = '42501';
  end if;

  update public.smm_posts
     set status = 'cancelled',
         last_error = 'owner_cancelled_unknown',
         updated_at = v_now
   where id = p_post_id
     and status = 'unknown';

  get diagnostics v_rows = row_count;

  if v_rows = 1 then
    insert into public.smm_attempts (
      post_id, phase, started_at, finished_at, outcome
    )
    values (p_post_id, 'recovery', v_now, v_now, 'owner_cancelled_unknown');
    return true;
  end if;

  return false;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 9. Function ownership and exact EXECUTE grants
-- ---------------------------------------------------------------------------

-- CREATE is needed only while changing function owners in public/private;
-- remove it immediately afterwards. smm_internal keeps USAGE only.
grant create on schema public to smm_internal;
grant create on schema private to smm_internal;

alter function private.smm_validate_payload(text, text, timestamptz)
  owner to smm_internal;
alter function private.smm_make_idempotency_key(uuid, text, text)
  owner to smm_internal;

alter function public.smm_is_current_user_admin()
  owner to smm_internal;
alter function public.smm_check_draft_rate_limit(text, integer, integer)
  owner to smm_internal;
alter function public.smm_create_material(text, text, text, jsonb)
  owner to smm_internal;
alter function public.smm_create_post(uuid, text, text, timestamptz)
  owner to smm_internal;
alter function public.smm_update_draft(uuid, text, timestamptz)
  owner to smm_internal;
alter function public.smm_list_owner_drafts()
  owner to smm_internal;
alter function public.smm_approve_post(uuid)
  owner to smm_internal;
alter function public.smm_recover_expired_leases()
  owner to smm_internal;
alter function public.smm_claim_post(text, text, integer)
  owner to smm_internal;
alter function public.smm_release_claim(uuid, text)
  owner to smm_internal;
alter function public.smm_start_sending(uuid, text, integer)
  owner to smm_internal;
alter function public.smm_finish_published(uuid, text, text, text, text)
  owner to smm_internal;
alter function public.smm_finish_failed(uuid, text, text, boolean)
  owner to smm_internal;
alter function public.smm_mark_unknown(uuid, text, text)
  owner to smm_internal;
alter function public.smm_resolve_unknown_published(uuid, text, text, text)
  owner to smm_internal;
alter function public.smm_authorize_retry(uuid)
  owner to smm_internal;
alter function public.smm_resolve_unknown_cancelled(uuid)
  owner to smm_internal;

revoke create on schema public from smm_internal;
revoke create on schema private from smm_internal;

-- All SECURITY DEFINER functions are closed to PUBLIC and every API role
-- before the exact single-role grants are applied.
revoke all on function public.smm_is_current_user_admin()
  from public, anon, authenticated, service_role;
revoke all on function public.smm_check_draft_rate_limit(text, integer, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_create_material(text, text, text, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_create_post(uuid, text, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_update_draft(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_list_owner_drafts()
  from public, anon, authenticated, service_role;
revoke all on function public.smm_approve_post(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_recover_expired_leases()
  from public, anon, authenticated, service_role;
revoke all on function public.smm_claim_post(text, text, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_release_claim(uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_start_sending(uuid, text, integer)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_finish_published(uuid, text, text, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_finish_failed(uuid, text, text, boolean)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_mark_unknown(uuid, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_resolve_unknown_published(uuid, text, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_authorize_retry(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.smm_resolve_unknown_cancelled(uuid)
  from public, anon, authenticated, service_role;

-- Owner-only introspection helper used by RLS itself and /admin/smm.
grant execute on function public.smm_is_current_user_admin()
  to authenticated;

-- Draft ingress is callable only by the site's server Secret API Key role.
grant execute on function public.smm_check_draft_rate_limit(text, integer, integer)
  to service_role;
grant execute on function public.smm_create_material(text, text, text, jsonb)
  to service_role;
grant execute on function public.smm_create_post(uuid, text, text, timestamptz)
  to service_role;
grant execute on function public.smm_update_draft(uuid, text, timestamptz)
  to service_role;

-- Owner review and unknown-state resolution are callable only by authenticated;
-- each function independently checks auth.uid() and profiles.role='admin'.
grant execute on function public.smm_list_owner_drafts()
  to authenticated;
grant execute on function public.smm_approve_post(uuid)
  to authenticated;
grant execute on function public.smm_resolve_unknown_published(uuid, text, text, text)
  to authenticated;
grant execute on function public.smm_authorize_retry(uuid)
  to authenticated;
grant execute on function public.smm_resolve_unknown_cancelled(uuid)
  to authenticated;

-- The GitHub publisher runner uses only the explicitly listed queue lifecycle RPCs.
grant execute on function public.smm_recover_expired_leases()
  to service_role;
grant execute on function public.smm_claim_post(text, text, integer)
  to service_role;
grant execute on function public.smm_release_claim(uuid, text)
  to service_role;
grant execute on function public.smm_start_sending(uuid, text, integer)
  to service_role;
grant execute on function public.smm_finish_published(uuid, text, text, text, text)
  to service_role;
grant execute on function public.smm_finish_failed(uuid, text, text, boolean)
  to service_role;
grant execute on function public.smm_mark_unknown(uuid, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- 10. Private SMM media bucket and owner-only Storage policy
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public)
values ('smm', 'smm', false)
on conflict (id) do nothing;

alter table storage.objects enable row level security;

drop policy if exists smm_owner_all on storage.objects;
create policy smm_owner_all
  on storage.objects
  for all to authenticated
  using (
    bucket_id = 'smm'
    and public.smm_is_current_user_admin()
  )
  with check (
    bucket_id = 'smm'
    and public.smm_is_current_user_admin()
  );

-- A restrictive guard ensures that an older broad/permissive Storage policy
-- cannot accidentally expose the newly-created private bucket. It leaves all
-- other buckets unchanged and uses auth.uid() + the protected profiles.role.
drop policy if exists smm_owner_restrictive on storage.objects;
create policy smm_owner_restrictive
  on storage.objects
  as restrictive
  for all to anon, authenticated
  using (
    case
      when bucket_id <> 'smm' then true
      when (select auth.uid()) is null then false
      else exists (
        select 1
          from public.profiles as profile
         where profile.id = (select auth.uid())
           and profile.role = 'admin'
      )
    end
  )
  with check (
    case
      when bucket_id <> 'smm' then true
      when (select auth.uid()) is null then false
      else exists (
        select 1
          from public.profiles as profile
         where profile.id = (select auth.uid())
           and profile.role = 'admin'
      )
    end
  );

-- ---------------------------------------------------------------------------
-- 11. Post-DDL assertions: fail the migration if its security contract is off
-- ---------------------------------------------------------------------------

do $assert$
declare
  v_smm_internal_count integer;
  v_owner_policy_count integer;
  v_is_definer boolean;
  v_has_search_path boolean;
begin
  if not exists (
    select 1 from storage.buckets
     where id = 'smm'
       and public is false
  ) then
    raise exception 'SMM Storage bucket is missing or not private';
  end if;

  if not exists (
    select 1 from pg_catalog.pg_class c
    where c.oid = 'public.smm_materials'::regclass and c.relrowsecurity
  ) or not exists (
    select 1 from pg_catalog.pg_class c
    where c.oid = 'public.smm_posts'::regclass and c.relrowsecurity
  ) or not exists (
    select 1 from pg_catalog.pg_class c
    where c.oid = 'public.smm_attempts'::regclass and c.relrowsecurity
  ) or not exists (
    select 1 from pg_catalog.pg_class c
    where c.oid = 'public.smm_receipts'::regclass and c.relrowsecurity
  ) then
    raise exception 'RLS must be enabled on all four SMM tables';
  end if;

  select pg_catalog.count(*)::integer
    into v_owner_policy_count
    from pg_catalog.pg_policies
   where schemaname = 'public'
     and tablename in ('smm_materials', 'smm_posts', 'smm_attempts', 'smm_receipts')
     and cmd = 'ALL'
     and 'authenticated' = any(roles)
     and 'smm_internal' = any(roles)
     and policyname in (
       'smm_materials_owner_and_internal',
       'smm_posts_owner_and_internal',
       'smm_attempts_owner_and_internal',
       'smm_receipts_owner_and_internal'
     )
     and qual like '%smm_is_current_user_admin%'
     and with_check like '%smm_internal%';

  if v_owner_policy_count <> 4 then
    raise exception 'Expected exactly one combined owner/internal policy per SMM table, found %', v_owner_policy_count;
  end if;

  if exists (
    select 1
      from pg_catalog.pg_policies
     where schemaname = 'public'
       and tablename in ('smm_materials', 'smm_posts', 'smm_attempts', 'smm_receipts')
       and policyname not in (
         'smm_materials_owner_and_internal',
         'smm_posts_owner_and_internal',
         'smm_attempts_owner_and_internal',
         'smm_receipts_owner_and_internal'
       )
  ) then
    raise exception 'Unexpected additional policy exists on an SMM table';
  end if;

  select pg_catalog.count(*)::integer
    into v_smm_internal_count
    from pg_catalog.pg_roles
   where rolname = 'smm_internal'
     and rolsuper = false
     and rolcreatedb = false
     and rolcreaterole = false
     and rolcanlogin = false
     and rolinherit = false
     and rolreplication = false
     and rolbypassrls = false;

  if v_smm_internal_count <> 1 then
    raise exception 'smm_internal must be non-login, non-inheriting, non-privileged and NOBYPASSRLS';
  end if;

  if pg_catalog.shobj_description(
       (select internal_role.oid
          from pg_catalog.pg_authid as internal_role
         where internal_role.rolname = 'smm_internal'),
       'pg_authid'
     ) is distinct from 'Managed by supabase/migrations/20261221_smm_queue.sql' then
    raise exception 'smm_internal ownership marker is missing';
  end if;

  if has_table_privilege('service_role', 'public.smm_materials', 'SELECT')
     or has_table_privilege('service_role', 'public.smm_materials', 'INSERT')
     or has_table_privilege('service_role', 'public.smm_materials', 'UPDATE')
     or has_table_privilege('service_role', 'public.smm_materials', 'DELETE')
     or has_table_privilege('service_role', 'public.smm_posts', 'SELECT')
     or has_table_privilege('service_role', 'public.smm_posts', 'INSERT')
     or has_table_privilege('service_role', 'public.smm_posts', 'UPDATE')
     or has_table_privilege('service_role', 'public.smm_posts', 'DELETE')
     or has_table_privilege('service_role', 'public.smm_attempts', 'SELECT')
     or has_table_privilege('service_role', 'public.smm_attempts', 'INSERT')
     or has_table_privilege('service_role', 'public.smm_attempts', 'UPDATE')
     or has_table_privilege('service_role', 'public.smm_attempts', 'DELETE')
     or has_table_privilege('service_role', 'public.smm_receipts', 'SELECT')
     or has_table_privilege('service_role', 'public.smm_receipts', 'INSERT')
     or has_table_privilege('service_role', 'public.smm_receipts', 'UPDATE')
     or has_table_privilege('service_role', 'public.smm_receipts', 'DELETE') then
    raise exception 'service_role unexpectedly has direct privileges on an SMM table';
  end if;

  if not has_table_privilege('authenticated', 'public.smm_posts', 'SELECT')
     or has_table_privilege('authenticated', 'public.smm_posts', 'INSERT')
     or has_table_privilege('authenticated', 'public.smm_posts', 'UPDATE')
     or has_table_privilege('authenticated', 'public.smm_posts', 'DELETE') then
    raise exception 'authenticated must have SELECT only on SMM tables';
  end if;

  select p.prosecdef,
         coalesce(p.proconfig, array[]::text[]) @> array['search_path=pg_catalog, pg_temp']::text[]
    into v_is_definer, v_has_search_path
    from pg_catalog.pg_proc as p
   where p.oid = 'public.smm_approve_post(uuid)'::regprocedure;

  if not coalesce(v_is_definer, false) or not coalesce(v_has_search_path, false) then
    raise exception 'smm_approve_post must be SECURITY DEFINER with a fixed search_path';
  end if;

  if has_function_privilege('anon', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE') then
    raise exception 'smm_approve_post EXECUTE grant matrix is incorrect';
  end if;

  if has_function_privilege('anon', 'public.smm_create_post(uuid,text,text,timestamp with time zone)'::regprocedure, 'EXECUTE')
     or has_function_privilege('authenticated', 'public.smm_create_post(uuid,text,text,timestamp with time zone)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('service_role', 'public.smm_create_post(uuid,text,text,timestamp with time zone)'::regprocedure, 'EXECUTE') then
    raise exception 'smm_create_post EXECUTE grant matrix is incorrect';
  end if;

  if exists (
    select 1
      from pg_catalog.pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'smm_owner_all'
       and not (
         permissive = 'PERMISSIVE'
         and cmd = 'ALL'
         and 'authenticated' = any(roles)
         and qual like '%bucket_id%'
         and qual like '%smm_is_current_user_admin%'
         and with_check like '%smm_is_current_user_admin%'
       )
  ) then
    raise exception 'SMM Storage owner policy is not correctly scoped';
  end if;

  if not exists (
    select 1
      from pg_catalog.pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'smm_owner_restrictive'
       and permissive = 'RESTRICTIVE'
       and cmd = 'ALL'
       and 'anon' = any(roles)
       and 'authenticated' = any(roles)
       and not ('public' = any(roles))
       and qual like '%bucket_id%'
       and qual like '%smm%'
       and with_check like '%bucket_id%'
       and with_check like '%smm%'
  ) then
    raise exception 'restrictive SMM Storage owner guard is missing';
  end if;
end;
$assert$;

commit;
