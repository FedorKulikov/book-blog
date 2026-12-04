\set ON_ERROR_STOP on

-- Run ONLY against a newly-created disposable PostgreSQL 17 database as superuser:
--   psql -v ON_ERROR_STOP=1 -f tests/sql/smm-queue.test.sql
-- This test bootstraps minimal Supabase roles/Auth/Storage fixtures when absent,
-- applies the migration twice to prove idempotency, then rolls back every
-- synthetic Auth/profile/SMM row. The schema objects remain only in the throwaway DB.
--
-- No real Supabase project, production user, real channel ID, or social API is used.
-- The synthetic Telegram chat_id below is -1 and is not a real destination.

do $roles$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    execute 'create role anon nologin';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    execute 'create role authenticated nologin';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    execute 'create role service_role nologin bypassrls';
  end if;
end;
$roles$;

create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key
);

create or replace function auth.uid()
returns uuid
language sql
stable
set search_path = pg_catalog
as $function$
  select nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid;
$function$;

grant usage on schema auth, public to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique,
  role text not null default 'user'
);

create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false
);

-- The repository's existing minimal Storage fixture omits buckets.name.
-- Add it only to this disposable test database, leaving production untouched.
alter table storage.buckets add column if not exists name text;
update storage.buckets set name = id where name is null;
alter table storage.buckets alter column name set not null;

create table if not exists storage.objects (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  bucket_id text not null,
  name text not null
);
grant usage on schema storage to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;

-- Applying twice is intentional. The second application must not fail.
\ir ../../supabase/migrations/20261221_smm_queue.sql
\ir ../../supabase/migrations/20261221_smm_queue.sql

begin;

-- Synthetic test users only. The UUIDs and username strings are test fixtures.
insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222');

insert into public.profiles (id, username, role) values
  ('11111111-1111-4111-8111-111111111111', 'smm-test-owner', 'admin'),
  ('22222222-2222-4222-8222-222222222222', 'smm-test-non-owner', 'user');

-- The migration creates metadata only; business tables must still be empty.
do $empty_after_migration$
begin
  if exists (select 1 from public.smm_materials)
     or exists (select 1 from public.smm_posts)
     or exists (select 1 from public.smm_attempts)
     or exists (select 1 from public.smm_receipts) then
    raise exception 'SMM migration unexpectedly inserted business rows';
  end if;
end;
$empty_after_migration$;

-- Security contract: table grants are SELECT-only for authenticated and none
-- for the service role; one owner SELECT policy and one internal policy exist
-- per table; all SMM functions are SECURITY DEFINER with a fixed search_path.
do $security_contract$
declare
  v_table text;
  v_policy_count integer;
  v_function_count integer;
begin
  foreach v_table in array array[
    'public.smm_materials',
    'public.smm_posts',
    'public.smm_attempts',
    'public.smm_receipts'
  ] loop
    if not coalesce(
      (select c.relrowsecurity
         from pg_catalog.pg_class as c
        where c.oid = v_table::regclass),
      false
    ) then
      raise exception 'RLS is not enabled on %', v_table;
    end if;

    if not has_table_privilege('authenticated', v_table, 'SELECT')
       or has_table_privilege('authenticated', v_table, 'INSERT')
       or has_table_privilege('authenticated', v_table, 'UPDATE')
       or has_table_privilege('authenticated', v_table, 'DELETE') then
      raise exception 'authenticated must have SELECT only on %', v_table;
    end if;

    if has_table_privilege('anon', v_table, 'SELECT')
       or has_table_privilege('anon', v_table, 'INSERT')
       or has_table_privilege('anon', v_table, 'UPDATE')
       or has_table_privilege('anon', v_table, 'DELETE')
       or has_table_privilege('service_role', v_table, 'SELECT')
       or has_table_privilege('service_role', v_table, 'INSERT')
       or has_table_privilege('service_role', v_table, 'UPDATE')
       or has_table_privilege('service_role', v_table, 'DELETE') then
      raise exception 'anon/service_role unexpectedly have direct table privileges on %', v_table;
    end if;
  end loop;

  select pg_catalog.count(*)::integer
    into v_policy_count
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

  if v_policy_count <> 4 then
    raise exception 'expected exactly one owner/internal policy per SMM table, found %', v_policy_count;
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
    raise exception 'unexpected additional policy exists on an SMM table';
  end if;

  select pg_catalog.count(*)::integer
    into v_function_count
    from pg_catalog.pg_proc as p
    join pg_catalog.pg_namespace as n on n.oid = p.pronamespace
   where n.nspname in ('public', 'private')
     and p.proname like 'smm\_%' escape '\'
     and (
       not p.prosecdef
       or not (
         coalesce(p.proconfig, array[]::text[])
         @> array['search_path=pg_catalog, pg_temp']::text[]
       )
     );

  if v_function_count <> 0 then
    raise exception '% SMM functions are missing SECURITY DEFINER/fixed search_path', v_function_count;
  end if;

  if exists (
    select 1
      from pg_catalog.pg_roles as smm_role
     where smm_role.rolname = 'smm_internal'
       and (
         smm_role.rolsuper
         or smm_role.rolcreatedb
         or smm_role.rolcreaterole
         or smm_role.rolcanlogin
         or smm_role.rolinherit
         or smm_role.rolreplication
         or smm_role.rolbypassrls
       )
  ) then
    raise exception 'smm_internal role has excessive role attributes';
  end if;

  if pg_catalog.shobj_description(
       (select internal_role.oid
          from pg_catalog.pg_authid as internal_role
         where internal_role.rolname = 'smm_internal'),
       'pg_authid'
     ) is distinct from 'Managed by supabase/migrations/20261221_smm_queue.sql' then
    raise exception 'smm_internal ownership marker is missing';
  end if;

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

  if not has_table_privilege('smm_internal', 'public.smm_materials', 'SELECT')
     or not has_table_privilege('smm_internal', 'public.smm_materials', 'INSERT')
     or not has_table_privilege('smm_internal', 'public.smm_materials', 'UPDATE')
     or has_table_privilege('smm_internal', 'public.smm_materials', 'DELETE')
     or not has_table_privilege('smm_internal', 'public.smm_posts', 'INSERT')
     or not has_table_privilege('smm_internal', 'public.smm_posts', 'UPDATE')
     or has_table_privilege('smm_internal', 'public.smm_posts', 'DELETE')
     or not has_table_privilege('smm_internal', 'public.smm_attempts', 'DELETE')
     or has_table_privilege('smm_internal', 'public.smm_attempts', 'UPDATE')
     or not has_table_privilege('smm_internal', 'public.smm_receipts', 'INSERT')
     or has_table_privilege('smm_internal', 'public.smm_receipts', 'UPDATE')
     or has_table_privilege('smm_internal', 'public.smm_receipts', 'DELETE') then
    raise exception 'smm_internal direct table grants exceed the narrow DML matrix';
  end if;

  if has_function_privilege('anon', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_approve_post(uuid)'::regprocedure, 'EXECUTE') then
    raise exception 'owner approval EXECUTE grant is not authenticated-only';
  end if;

  if has_function_privilege('anon', 'public.smm_resolve_unknown_published(uuid,text,text,text)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_resolve_unknown_published(uuid,text,text,text)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_resolve_unknown_published(uuid,text,text,text)'::regprocedure, 'EXECUTE')
     or has_function_privilege('anon', 'public.smm_authorize_retry(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_authorize_retry(uuid)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_authorize_retry(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('anon', 'public.smm_resolve_unknown_cancelled(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_resolve_unknown_cancelled(uuid)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_resolve_unknown_cancelled(uuid)'::regprocedure, 'EXECUTE') then
    raise exception 'unknown-resolution RPC EXECUTE grants are not authenticated-only';
  end if;

  if has_function_privilege('anon', 'public.smm_create_post(uuid,text,text,timestamptz)'::regprocedure, 'EXECUTE')
     or has_function_privilege('authenticated', 'public.smm_create_post(uuid,text,text,timestamptz)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('service_role', 'public.smm_create_post(uuid,text,text,timestamptz)'::regprocedure, 'EXECUTE') then
    raise exception 'draft creation EXECUTE grant is not service_role-only';
  end if;

  if has_function_privilege('anon', 'public.smm_claim_post(text,text,integer)'::regprocedure, 'EXECUTE')
     or has_function_privilege('authenticated', 'public.smm_claim_post(text,text,integer)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('service_role', 'public.smm_claim_post(text,text,integer)'::regprocedure, 'EXECUTE') then
    raise exception 'publisher claim EXECUTE grant is not service_role-only';
  end if;

  if has_function_privilege('anon', 'private.smm_is_admin(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('authenticated', 'private.smm_is_admin(uuid)'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'private.smm_is_admin(uuid)'::regprocedure, 'EXECUTE')
     or not has_function_privilege('smm_internal', 'private.smm_is_admin(uuid)'::regprocedure, 'EXECUTE') then
    raise exception 'private owner-role predicate must be callable only by smm_internal';
  end if;

  if not exists (
    select 1
      from storage.buckets
     where id = 'smm'
       and name = 'smm'
       and public is false
  ) then
    raise exception 'smm Storage bucket must exist and be private';
  end if;

  if not exists (
    select 1
      from pg_catalog.pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'smm_owner_all'
       and permissive = 'PERMISSIVE'
       and cmd = 'ALL'
       and 'authenticated' = any(roles)
       and qual like '%bucket_id%'
       and qual like '%smm_is_current_user_admin%'
       and with_check like '%smm_is_current_user_admin%'
  ) then
    raise exception 'owner-only Storage policy for bucket smm is missing';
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
       and qual like '%smm_is_current_user_admin%'
       and with_check like '%bucket_id%'
       and with_check like '%smm%'
       and with_check like '%smm_is_current_user_admin%'
  ) then
    raise exception 'restrictive Storage guard for bucket smm is missing';
  end if;

  if has_function_privilege('anon', 'public.smm_is_current_user_admin()'::regprocedure, 'EXECUTE')
     or has_function_privilege('service_role', 'public.smm_is_current_user_admin()'::regprocedure, 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.smm_is_current_user_admin()'::regprocedure, 'EXECUTE') then
    raise exception 'current-user owner predicate must be authenticated-only';
  end if;
end;
$security_contract$;

-- Create only synthetic draft fixtures through the restricted service RPCs.
set local role service_role;

do $create_fixtures$
declare
  v_owner_material uuid;
  v_claimed_material uuid;
  v_sending_material uuid;
  v_hash_material_one uuid;
  v_hash_material_two uuid;
  v_post_owner uuid;
  v_post_claimed uuid;
  v_post_sending uuid;
  v_post_hash_one uuid;
  v_scheduled_at timestamptz := pg_catalog.date_trunc('second', pg_catalog.clock_timestamp() - interval '1 day');
  v_scheduled_text text;
  v_payload_owner text;
  v_payload_claimed text;
  v_payload_sending text;
  v_payload_duplicate text;
  v_duplicate_rejected boolean := false;
  v_constraint_name text;
begin
  v_scheduled_text := pg_catalog.to_char(
    v_scheduled_at at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS"Z"'
  );

  v_owner_material := public.smm_create_material(
    'smm-test-owner-approval', 'Synthetic owner approval test', '', '[]'::jsonb
  );
  v_claimed_material := public.smm_create_material(
    'smm-test-expired-claim', 'Synthetic expired claim test', '', '[]'::jsonb
  );
  v_sending_material := public.smm_create_material(
    'smm-test-expired-sending', 'Synthetic expired sending test', '', '[]'::jsonb
  );
  v_hash_material_one := public.smm_create_material(
    'smm-test-hash-one', 'Synthetic duplicate hash first', '', '[]'::jsonb
  );
  v_hash_material_two := public.smm_create_material(
    'smm-test-hash-two', 'Synthetic duplicate hash second', '', '[]'::jsonb
  );

  v_payload_owner := pg_catalog.format(
    '{"addressee":{"chat_id":-1},"attachments":[],"body":"Owner approval fixture","image":null,"options":{},"platform":"telegram","scheduled_at":"%s"}',
    v_scheduled_text
  );
  v_payload_claimed := pg_catalog.format(
    '{"addressee":{"chat_id":-1},"attachments":[],"body":"Expired claim fixture","image":null,"options":{},"platform":"telegram","scheduled_at":"%s"}',
    v_scheduled_text
  );
  v_payload_sending := pg_catalog.format(
    '{"addressee":{"chat_id":-1},"attachments":[],"body":"Expired sending fixture","image":null,"options":{},"platform":"telegram","scheduled_at":"%s"}',
    v_scheduled_text
  );
  v_payload_duplicate := pg_catalog.format(
    '{"addressee":{"chat_id":-1},"attachments":[],"body":"Duplicate hash fixture","image":null,"options":{},"platform":"telegram","scheduled_at":"%s"}',
    v_scheduled_text
  );

  v_post_owner := public.smm_create_post(
    v_owner_material, 'telegram', v_payload_owner, v_scheduled_at
  );
  v_post_claimed := public.smm_create_post(
    v_claimed_material, 'telegram', v_payload_claimed, v_scheduled_at
  );
  v_post_sending := public.smm_create_post(
    v_sending_material, 'telegram', v_payload_sending, v_scheduled_at
  );
  v_post_hash_one := public.smm_create_post(
    v_hash_material_one, 'telegram', v_payload_duplicate, v_scheduled_at
  );

  begin
    perform public.smm_create_post(
      v_hash_material_two, 'telegram', v_payload_duplicate, v_scheduled_at
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      v_duplicate_rejected := (v_constraint_name = 'smm_posts_platform_payload_hash_unique');
  end;

  if not v_duplicate_rejected then
    raise exception 'duplicate platform/payload_hash was not rejected by smm_posts_platform_payload_hash_unique';
  end if;

  perform pg_catalog.set_config('smm.test.owner_post', v_post_owner::text, true);
  perform pg_catalog.set_config('smm.test.claimed_post', v_post_claimed::text, true);
  perform pg_catalog.set_config('smm.test.sending_post', v_post_sending::text, true);
  perform pg_catalog.set_config('smm.test.duplicate_post', v_post_hash_one::text, true);
end;
$create_fixtures$;

reset role;

-- A signed-in non-owner cannot approve, even when they know the post UUID.
set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '22222222-2222-4222-8222-222222222222',
  true
);

do $non_owner_approval$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.owner_post')::uuid;
begin
  begin
    perform public.smm_approve_post(v_post_id);
    raise exception 'non-owner unexpectedly approved an SMM post';
  exception
    when insufficient_privilege then
      null;
  end;
end;
$non_owner_approval$;

-- The real owner can approve one exact post; each of the queue lifecycle
-- scenarios is approved separately and remains isolated from the others.
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);

do $owner_approval$
begin
  perform public.smm_approve_post(
    pg_catalog.current_setting('smm.test.owner_post')::uuid
  );
end;
$owner_approval$;

reset role;

-- 1. Double claim: the first run receives exactly one row. A second run cannot
-- receive the same row while its status is claimed and the lease is active.
set local role service_role;

do $double_claim$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.owner_post')::uuid;
  v_count integer;
  v_run_id text;
begin
  select pg_catalog.count(*)::integer, pg_catalog.min(claim.id::text)
    into v_count, v_run_id
    from public.smm_claim_post('smm-double-claim-run-1', 'telegram', 300) as claim;

  if v_count <> 1 or v_run_id is null or v_run_id <> v_post_id::text then
    raise exception 'first claim must return exactly the single approved test post';
  end if;

  select pg_catalog.count(*)::integer
    into v_count
    from public.smm_claim_post('smm-double-claim-run-2', 'telegram', 300);

  if v_count <> 0 then
    raise exception 'second claim unexpectedly returned the already-claimed post';
  end if;
end;
$double_claim$;

reset role;

-- Approve only the next fixture so the claim remains deterministic.
set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);
select public.smm_approve_post(
  pg_catalog.current_setting('smm.test.sending_post')::uuid
);
reset role;

-- 2. A sending lease that expires becomes unknown, never approved/retryable.
set local role service_role;

do $start_sending$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.sending_post')::uuid;
  v_count integer;
begin
  select pg_catalog.count(*)::integer
    into v_count
    from public.smm_claim_post('smm-expired-sending-run', 'telegram', 300);

  if v_count <> 1 then
    raise exception 'could not claim the approved sending fixture';
  end if;

  if not public.smm_start_sending(
    v_post_id, 'smm-expired-sending-run', 300
  ) then
    raise exception 'claimed post did not transition to sending';
  end if;
end;
$start_sending$;

reset role;

update public.smm_posts
   set lease_expires_at = pg_catalog.clock_timestamp() - interval '1 minute'
 where id = pg_catalog.current_setting('smm.test.sending_post')::uuid;

set local role service_role;
do $recover_sending$
declare
  v_recovered integer;
begin
  v_recovered := public.smm_recover_expired_leases();
  if v_recovered <> 1 then
    raise exception 'expected one expired sending lease to be recovered, got %', v_recovered;
  end if;
end;
$recover_sending$;

reset role;

do $assert_unknown$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.sending_post')::uuid;
  v_status text;
  v_audit_run_id text;
begin
  select status into v_status
    from public.smm_posts
   where id = v_post_id;

  select run_id into v_audit_run_id
    from public.smm_attempts
   where post_id = v_post_id
     and phase = 'recovery'
     and outcome = 'expired_sending_marked_unknown'
   order by started_at desc, id desc
   limit 1;

  if v_status is distinct from 'unknown' or v_audit_run_id is distinct from 'smm-expired-sending-run' then
    raise exception 'expired sending must be unknown with the original run_id in audit';
  end if;
end;
$assert_unknown$;

-- Approve the final fixture only after the sending recovery has completed.
set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);
select public.smm_approve_post(
  pg_catalog.current_setting('smm.test.claimed_post')::uuid
);
reset role;

-- 3. An expired claimed lease returns to approved and audits the ORIGINAL
-- run_id before clearing the live run_id column.
set local role service_role;

do $claim_expired_claimed$
declare
  v_count integer;
begin
  select pg_catalog.count(*)::integer
    into v_count
    from public.smm_claim_post('smm-expired-claimed-run', 'telegram', 300);

  if v_count <> 1 then
    raise exception 'could not claim the approved claimed-lease fixture';
  end if;
end;
$claim_expired_claimed$;

reset role;

update public.smm_posts
   set lease_expires_at = pg_catalog.clock_timestamp() - interval '1 minute'
 where id = pg_catalog.current_setting('smm.test.claimed_post')::uuid;

set local role service_role;
do $recover_claimed$
declare
  v_recovered integer;
begin
  v_recovered := public.smm_recover_expired_leases();
  if v_recovered <> 1 then
    raise exception 'expected one expired claimed lease to be recovered, got %', v_recovered;
  end if;
end;
$recover_claimed$;

reset role;

do $assert_claimed_recovery$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.claimed_post')::uuid;
  v_status text;
  v_live_run_id text;
  v_audit_run_id text;
begin
  select status, run_id
    into v_status, v_live_run_id
    from public.smm_posts
   where id = v_post_id;

  select run_id into v_audit_run_id
    from public.smm_attempts
   where post_id = v_post_id
     and phase = 'recovery'
     and outcome = 'expired_claim_returned_to_approved'
   order by started_at desc, id desc
   limit 1;

  if v_status is distinct from 'approved'
     or v_live_run_id is not null
     or v_audit_run_id is distinct from 'smm-expired-claimed-run' then
    raise exception 'expired claimed post must return to approved and preserve its original run_id in audit';
  end if;
end;
$assert_claimed_recovery$;

-- 4. Owner-only manual resolution of uncertain publisher results.
-- A non-owner must not be able to cancel or resolve an unknown post.
set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '22222222-2222-4222-8222-222222222222',
  true
);

do $non_owner_unknown_resolution$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.sending_post')::uuid;
begin
  begin
    perform public.smm_resolve_unknown_cancelled(v_post_id);
    raise exception 'non-owner unexpectedly resolved an unknown SMM post';
  exception
    when insufficient_privilege then
      null;
  end;
end;
$non_owner_unknown_resolution$;

reset role;

-- Owner finds the message and records a manual receipt. This must change the
-- post to published, persist the receipt, and append an audit event.
set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);

do $owner_resolve_published$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.sending_post')::uuid;
begin
  if not public.smm_resolve_unknown_published(
    v_post_id,
    'smm-test-external-123',
    'https://t.me/smm_test_channel/123',
    pg_catalog.repeat('a', 64)
  ) then
    raise exception 'owner could not resolve the found Telegram publication';
  end if;
end;
$owner_resolve_published$;

reset role;

do $assert_owner_resolve_published$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.sending_post')::uuid;
  v_status text;
  v_external_id text;
  v_post_url text;
  v_receipt_count integer;
  v_audit_count integer;
begin
  select status, external_id, post_url
    into v_status, v_external_id, v_post_url
    from public.smm_posts
   where id = v_post_id;

  select pg_catalog.count(*)::integer
    into v_receipt_count
    from public.smm_receipts
   where platform = 'telegram'
     and external_id = 'smm-test-external-123';

  select pg_catalog.count(*)::integer
    into v_audit_count
    from public.smm_attempts
   where post_id = v_post_id
     and phase = 'recovery'
     and outcome = 'owner_resolved_published';

  if v_status is distinct from 'published'
     or v_external_id is distinct from 'smm-test-external-123'
     or v_post_url is distinct from 'https://t.me/smm_test_channel/123'
     or v_receipt_count <> 1
     or v_audit_count <> 1 then
    raise exception 'manual published resolution did not persist post, receipt and audit state';
  end if;
end;
$assert_owner_resolve_published$;

-- Retry is allowed only after an explicit owner action, and it records both
-- the responsible owner and timestamp. Use a separate expired-claim fixture.
update public.smm_posts
   set status = 'unknown',
       updated_at = pg_catalog.clock_timestamp()
 where id = pg_catalog.current_setting('smm.test.claimed_post')::uuid;

set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);

do $owner_authorize_retry$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.claimed_post')::uuid;
begin
  if not public.smm_authorize_retry(v_post_id) then
    raise exception 'owner could not authorize a retry for an unknown post without a receipt';
  end if;
end;
$owner_authorize_retry$;

reset role;

do $assert_owner_authorize_retry$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.claimed_post')::uuid;
  v_status text;
  v_retry_owner uuid;
  v_retry_at timestamptz;
  v_audit_count integer;
begin
  select status, retry_authorized_by, retry_authorized_at
    into v_status, v_retry_owner, v_retry_at
    from public.smm_posts
   where id = v_post_id;

  select pg_catalog.count(*)::integer
    into v_audit_count
    from public.smm_attempts
   where post_id = v_post_id
     and phase = 'recovery'
     and outcome = 'owner_authorized_retry';

  if v_status is distinct from 'approved'
     or v_retry_owner is distinct from '11111111-1111-4111-8111-111111111111'::uuid
     or v_retry_at is null
     or v_audit_count <> 1 then
    raise exception 'owner retry authorization did not persist state and audit';
  end if;
end;
$assert_owner_authorize_retry$;

-- A matching receipt blocks an unsafe retry.
update public.smm_posts
   set status = 'unknown',
       updated_at = pg_catalog.clock_timestamp()
 where id = pg_catalog.current_setting('smm.test.duplicate_post')::uuid;

insert into public.smm_receipts (platform, external_id, payload_hash, raw)
select post.platform, 'smm-test-retry-blocker', post.payload_hash,
       '{"source":"synthetic_retry_blocker"}'::jsonb
  from public.smm_posts as post
 where post.id = pg_catalog.current_setting('smm.test.duplicate_post')::uuid;

set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);

do $owner_retry_receipt_block$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.duplicate_post')::uuid;
  v_rejected boolean := false;
begin
  begin
    perform public.smm_authorize_retry(v_post_id);
  exception
    when sqlstate '22023' then
      v_rejected := true;
  end;

  if not v_rejected then
    raise exception 'retry unexpectedly allowed when a receipt already exists for the payload';
  end if;
end;
$owner_retry_receipt_block$;

reset role;

-- Cancellation closes only the queue record and writes an audit event; it
-- does not delete or mutate a remote publication.
update public.smm_posts
   set status = 'unknown',
       run_id = null,
       claimed_at = null,
       lease_expires_at = null,
       sending_started_at = null,
       updated_at = pg_catalog.clock_timestamp()
 where id = pg_catalog.current_setting('smm.test.owner_post')::uuid;

set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);

do $owner_cancel_unknown$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.owner_post')::uuid;
begin
  if not public.smm_resolve_unknown_cancelled(v_post_id) then
    raise exception 'owner could not cancel an unknown post';
  end if;
end;
$owner_cancel_unknown$;

reset role;

do $assert_owner_cancel_unknown$
declare
  v_post_id uuid := pg_catalog.current_setting('smm.test.owner_post')::uuid;
  v_status text;
  v_audit_count integer;
begin
  select status into v_status
    from public.smm_posts
   where id = v_post_id;

  select pg_catalog.count(*)::integer
    into v_audit_count
    from public.smm_attempts
   where post_id = v_post_id
     and phase = 'recovery'
     and outcome = 'owner_cancelled_unknown';

  if v_status is distinct from 'cancelled' or v_audit_count <> 1 then
    raise exception 'owner cancellation did not persist cancelled state and audit';
  end if;
end;
$assert_owner_cancel_unknown$;

-- 5. Private Storage bucket access: an anon user and an authenticated
-- non-owner cannot see the object; the owner can see it. The fixture row is
-- rolled back at the end of this script.
reset role;

insert into storage.objects (bucket_id, name)
values ('smm', 'smm-test-private-object.bin');

-- Clear the synthetic owner JWT claim before exercising the anon role.
select pg_catalog.set_config('request.jwt.claim.sub', '', true);
set local role anon;
do $anon_storage_denied$
declare
  v_count integer;
begin
  select pg_catalog.count(*)::integer
    into v_count
    from storage.objects
   where bucket_id = 'smm';
  if v_count <> 0 then
    raise exception 'anon unexpectedly read an object from the private SMM bucket';
  end if;
end;
$anon_storage_denied$;
reset role;

set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '22222222-2222-4222-8222-222222222222',
  true
);
do $non_owner_storage_denied$
declare
  v_count integer;
begin
  select pg_catalog.count(*)::integer
    into v_count
    from storage.objects
   where bucket_id = 'smm';
  if v_count <> 0 then
    raise exception 'authenticated non-owner unexpectedly read the private SMM bucket';
  end if;
end;
$non_owner_storage_denied$;
reset role;

set local role authenticated;
select pg_catalog.set_config(
  'request.jwt.claim.sub',
  '11111111-1111-4111-8111-111111111111',
  true
);
do $owner_storage_allowed$
declare
  v_count integer;
begin
  select pg_catalog.count(*)::integer
    into v_count
    from storage.objects
   where bucket_id = 'smm';
  if v_count <> 1 then
    raise exception 'site owner could not read the private SMM Storage object';
  end if;
end;
$owner_storage_allowed$;
reset role;

rollback;
