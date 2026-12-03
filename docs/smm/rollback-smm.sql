-- MANUAL ROLLBACK ONLY — never add this file to an automatic migration runner.
--
-- Intended only for a deliberate rollback decision after inspecting the project.
-- This script refuses to run if any SMM business row or Storage object exists.
-- It does not delete uploaded media, user data, profiles, posts, books, or policies
-- belonging to any existing application feature.
--
-- Run as a database owner in a maintenance window, after stopping all SMM jobs.

begin;

do $guard$
begin
  if exists (select 1 from public.smm_materials)
     or exists (select 1 from public.smm_posts)
     or exists (select 1 from public.smm_attempts)
     or exists (select 1 from public.smm_receipts) then
    raise exception
      'SMM rollback refused: one or more SMM tables contain rows; export/resolve them manually first';
  end if;

  if exists (
    select 1
      from storage.objects
     where bucket_id = 'smm'
  ) then
    raise exception
      'SMM rollback refused: bucket smm contains Storage objects; do not delete uploaded media';
  end if;
end;
$guard$;

-- Remove only the two policies introduced for this dedicated bucket.
drop policy if exists smm_owner_restrictive on storage.objects;
drop policy if exists smm_owner_all on storage.objects;

-- Remove the SMM policies only; no existing public.profiles/posts/books policy is touched.
drop policy if exists smm_materials_internal_all on public.smm_materials;
drop policy if exists smm_posts_internal_all on public.smm_posts;
drop policy if exists smm_attempts_internal_all on public.smm_attempts;
drop policy if exists smm_receipts_internal_all on public.smm_receipts;
drop policy if exists smm_materials_owner_select on public.smm_materials;
drop policy if exists smm_posts_owner_select on public.smm_posts;
drop policy if exists smm_attempts_owner_select on public.smm_attempts;
drop policy if exists smm_receipts_owner_select on public.smm_receipts;
drop policy if exists smm_materials_owner_and_internal on public.smm_materials;
drop policy if exists smm_posts_owner_and_internal on public.smm_posts;
drop policy if exists smm_attempts_owner_and_internal on public.smm_attempts;
drop policy if exists smm_receipts_owner_and_internal on public.smm_receipts;

-- Remove the RPC surface before its private helpers.
drop function if exists public.smm_check_draft_rate_limit(text, integer, integer);
drop function if exists public.smm_create_material(text, text, text, jsonb);
drop function if exists public.smm_create_post(uuid, text, text, timestamptz);
drop function if exists public.smm_update_draft(uuid, text, timestamptz);
drop function if exists public.smm_list_owner_drafts();
drop function if exists public.smm_approve_post(uuid);
drop function if exists public.smm_recover_expired_leases();
drop function if exists public.smm_claim_post(text, text, integer);
drop function if exists public.smm_release_claim(uuid, text);
drop function if exists public.smm_start_sending(uuid, text, integer);
drop function if exists public.smm_finish_published(uuid, text, text, text, text);
drop function if exists public.smm_finish_failed(uuid, text, text, boolean);
drop function if exists public.smm_mark_unknown(uuid, text, text);
drop function if exists public.smm_resolve_unknown_published(uuid, text, text, text);
drop function if exists public.smm_authorize_retry(uuid);
drop function if exists public.smm_resolve_unknown_cancelled(uuid);
drop function if exists public.smm_is_current_user_admin();

drop function if exists private.smm_validate_payload(text, text, timestamptz);
drop function if exists private.smm_make_idempotency_key(uuid, text, text);
drop function if exists private.smm_is_admin(uuid);

-- Drop in dependency order. No CASCADE: an unexpected dependency must stop rollback.
drop table if exists public.smm_receipts;
drop table if exists public.smm_attempts;
drop table if exists public.smm_posts;
drop table if exists public.smm_materials;

-- Keep the bucket metadata row. The migration deliberately uses ON CONFLICT DO NOTHING,
-- so an empty bucket with ID smm could have existed before this migration. After
-- confirming that this migration created it, an owner may remove that empty bucket
-- manually in a separate, deliberate maintenance action.

-- Revoke only the grants introduced for the dedicated internal role.
revoke all on schema public from smm_internal;
revoke all on schema private from smm_internal;
revoke all on schema auth from smm_internal;
revoke execute on function auth.uid() from smm_internal;

-- Refuse to remove a pre-existing or repurposed role. The migration sets
-- this marker only when it creates smm_internal itself.
do $role_guard$
declare
  v_comment text;
begin
  select pg_catalog.shobj_description(internal_role.oid, 'pg_authid')
    into v_comment
    from pg_catalog.pg_authid as internal_role
   where internal_role.rolname = 'smm_internal';

  if v_comment is distinct from 'Managed by supabase/migrations/20261221_smm_queue.sql' then
    raise exception 'Rollback refused: smm_internal is not marked as owned by this migration';
  end if;
end;
$role_guard$;

-- The role must no longer own SMM objects. DROP ROLE intentionally has no CASCADE.
drop role if exists smm_internal;

commit;
