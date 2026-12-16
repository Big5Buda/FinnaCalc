-- SnapTrade per-key session isolation. Run once in the Supabase SQL editor as
-- postgres, AFTER snaptrade_key_ownership.sql and AFTER the isolation-aware
-- backend is deployed (that code works against both the old and new shapes).
--
-- Before: one SnapTrade session per app user (primary key user_id).
-- After:  at most one session per app user PER CLIENT ID (primary key
--         (user_id, client_id)), so a user whose recorded mapping belongs to an
--         inactive key can receive a separate session under the active key
--         while the inactive key's row and vendor connections are preserved
--         untouched for a possible reversal.
--
-- No row is updated, relabeled or removed. No credential is read or rewritten.
-- RLS stays enabled with no policies. Safe to re-run. Any unexpected shape
-- (missing client_id, unknown primary key, duplicate st_user_id) aborts the
-- whole transaction without a change.
begin;

do $$
declare
  pk_name text;
  pk_cols text[];
  st_attnum smallint;
begin
  if not exists (select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'snaptrade_users'
        and column_name = 'client_id' and is_nullable = 'NO') then
    raise exception 'snaptrade_key_ownership_migration_required';
  end if;

  select c.conname, array_agg(a.attname::text order by k.ord)
    into pk_name, pk_cols
    from pg_constraint c
    cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
   where c.conrelid = 'public.snaptrade_users'::regclass and c.contype = 'p'
   group by c.conname;

  if pk_cols is distinct from array['user_id', 'client_id'] then
    if pk_cols is distinct from array['user_id'] then
      raise exception 'snaptrade_users_unexpected_primary_key';
    end if;
    execute format('alter table public.snaptrade_users drop constraint %I', pk_name);
    alter table public.snaptrade_users
      add constraint snaptrade_users_pkey primary key (user_id, client_id);
  end if;

  -- A SnapTrade user ID identifies exactly one stored session, which webhook
  -- ownership relies on. Fails (and rolls back) if duplicates already exist.
  select attnum into st_attnum from pg_attribute
   where attrelid = 'public.snaptrade_users'::regclass and attname = 'st_user_id';
  if not exists (select 1 from pg_index i
      where i.indrelid = 'public.snaptrade_users'::regclass and i.indisunique
        and i.indisvalid and i.indpred is null and i.indexprs is null
        and i.indnkeyatts = 1 and i.indkey[0] = st_attnum) then
    create unique index snaptrade_users_st_user_id_key on public.snaptrade_users (st_user_id);
  end if;
end;
$$;

-- Same signature as snaptrade_key_ownership.sql, so already-deployed callers
-- keep working. It now locks the exact (user, client) row: a deletion for one
-- key can never remove another key's session, and a replacement session under
-- the same key (different SnapTrade user) is refused.
create or replace function public.delete_snaptrade_session(
  p_user_id uuid, p_client_id text, p_st_user_id text
) returns void language plpgsql security definer set search_path = public as $$
declare
  stored public.snaptrade_users%rowtype;
  previous_guard text;
begin
  if p_user_id is null or p_client_id is null or p_st_user_id is null then
    raise exception 'snaptrade_session_owner_required';
  end if;
  select * into stored from public.snaptrade_users
   where user_id = p_user_id and client_id = p_client_id for update;
  if not found then return; end if;
  if p_st_user_id is distinct from stored.st_user_id then
    raise exception 'snaptrade_session_owner_changed';
  end if;
  previous_guard := current_setting('finnacalc.snaptrade_session_delete', true);
  perform set_config('finnacalc.snaptrade_session_delete',
    jsonb_build_array(p_user_id, p_client_id, p_st_user_id)::text, true);
  delete from public.snaptrade_users
   where user_id = p_user_id and client_id = p_client_id and st_user_id = p_st_user_id;
  perform set_config('finnacalc.snaptrade_session_delete', coalesce(previous_guard, ''), true);
end;
$$;
revoke all on function public.delete_snaptrade_session(uuid, text, text) from public, anon, authenticated;
grant execute on function public.delete_snaptrade_session(uuid, text, text) to service_role;

alter table public.snaptrade_users enable row level security;

commit;
