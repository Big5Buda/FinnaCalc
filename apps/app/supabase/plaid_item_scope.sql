-- Plaid Item environment and product scope — run once in the Supabase SQL
-- editor AFTER plaid_items.sql, plaid_item_limit.sql, bank_connection_addon.sql
-- and annual_inactivity_cleanup.sql, and BEFORE deploying the environment-aware
-- application. Additive and safe to re-run.
--
-- Why: plaid_items was keyed by account only. A Sandbox access token does not
-- work in Production (and the reverse), so one store shared by a Sandbox and a
-- Production deployment would read, count against the allowance, and try to
-- revoke the other environment's Items with the wrong secret. Investments
-- Items (brokerage) must also stay apart from Transactions Items (budget):
-- separate allowance, separate list, separate disconnect.
--
-- Existing rows:
--   * plaid_env is backfilled from the access token's own environment prefix
--     (access-sandbox-…, access-production-…, access-development-…). A row
--     whose token has none of those prefixes stays NULL: no deployment will
--     read or count it, and account deletion refuses to proceed until an
--     operator resolves it (see docs/deploying.md).
--   * product is backfilled to 'transactions': before this migration only the
--     bank link path stored Items (the legacy holdings import never stored one).
--
-- The application deployed before this migration keeps working afterwards:
-- its inserts omit both columns, the trigger derives plaid_env from the token
-- and product defaults to 'transactions'. The five-argument
-- save_plaid_item_with_limit is left in place for that application and for
-- rollback; it counts every row the account holds, which can only refuse a
-- link, never admit one over the cap.

begin;

alter table public.plaid_items add column if not exists plaid_env text;
alter table public.plaid_items add column if not exists product text;
alter table public.plaid_items add column if not exists balance_refreshed_at timestamptz;

create or replace function public.plaid_env_from_access_token(p_access_token text)
returns text language sql immutable set search_path = public as $$
  select case
    when p_access_token like 'access-sandbox-%' then 'sandbox'
    when p_access_token like 'access-production-%' then 'production'
    when p_access_token like 'access-development-%' then 'development'
  end;
$$;

update public.plaid_items
   set plaid_env = public.plaid_env_from_access_token(access_token)
 where plaid_env is null;
update public.plaid_items set product = 'transactions' where product is null;

alter table public.plaid_items alter column product set default 'transactions';
alter table public.plaid_items alter column product set not null;

alter table public.plaid_items drop constraint if exists plaid_items_plaid_env_check;
alter table public.plaid_items add constraint plaid_items_plaid_env_check
  check (plaid_env is null or plaid_env in ('sandbox', 'production', 'development'));
alter table public.plaid_items drop constraint if exists plaid_items_product_check;
alter table public.plaid_items add constraint plaid_items_product_check
  check (product in ('transactions', 'investments'));

-- Rows written by the pre-migration application omit plaid_env.
create or replace function public.plaid_items_fill_env()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.plaid_env is null then
    new.plaid_env := public.plaid_env_from_access_token(new.access_token);
  end if;
  return new;
end $$;
drop trigger if exists plaid_items_fill_env on public.plaid_items;
create trigger plaid_items_fill_env before insert or update of access_token, plaid_env
  on public.plaid_items for each row execute function public.plaid_items_fill_env();

create index if not exists plaid_items_user_env_product_idx
  on public.plaid_items (user_id, plaid_env, product);

-- Atomic admission scoped to one environment and one product. Same advisory
-- lock key as save_plaid_item_with_limit, so old and new application code
-- serialize against each other during a rolling deploy.
create or replace function public.save_plaid_item_scoped(
  p_user_id uuid, p_item_id text, p_access_token text, p_institution text,
  p_max_items int, p_plaid_env text, p_product text
) returns void language plpgsql security definer set search_path = public as $$
declare
  existing_owner uuid;
  existing_env text;
  existing_product text;
  token_env text := public.plaid_env_from_access_token(p_access_token);
begin
  if p_plaid_env is null or p_plaid_env not in ('sandbox', 'production')
     or p_product is null or p_product not in ('transactions', 'investments') then
    raise exception 'invalid_plaid_scope';
  end if;
  -- A token that names another environment is a misconfigured deployment.
  if token_env is not null and token_env <> p_plaid_env then
    raise exception 'invalid_plaid_scope';
  end if;
  -- Never trust the argument to be generous; a bug can refuse, not grant.
  if p_max_items is null or p_max_items < 2 then p_max_items := 2; end if;
  perform pg_advisory_xact_lock(hashtextextended('plaid:' || p_user_id::text, 0));
  select user_id, plaid_env, product into existing_owner, existing_env, existing_product
    from plaid_items where item_id = p_item_id for update;
  if found then
    if existing_owner <> p_user_id then raise exception 'item_owned_by_another_account'; end if;
    if existing_env is distinct from p_plaid_env or existing_product <> p_product then
      raise exception 'item_scope_conflict';
    end if;
    update plaid_items set access_token = p_access_token, institution = p_institution, updated_at = now()
     where item_id = p_item_id and user_id = p_user_id;
    return;
  end if;
  if (select count(*) from plaid_items
       where user_id = p_user_id and plaid_env = p_plaid_env and product = p_product) >= p_max_items then
    raise exception 'plaid_connection_limit_reached';
  end if;
  insert into plaid_items(user_id, item_id, access_token, institution, plaid_env, product, updated_at)
  values (p_user_id, p_item_id, p_access_token, p_institution, p_plaid_env, p_product, now());
end;
$$;
revoke all on function public.save_plaid_item_scoped(uuid, text, text, text, int, text, text) from public, anon, authenticated;
grant execute on function public.save_plaid_item_scoped(uuid, text, text, text, int, text, text) to service_role;

-- Durable per-Item cooldown for the billable real-time balance read. Returns
-- the item ids claimed now; the others were refreshed too recently.
create or replace function public.claim_plaid_balance_refresh(
  p_user_id uuid, p_item_ids text[], p_plaid_env text, p_cooldown_seconds int
) returns setof text language sql security definer set search_path = public as $$
  update plaid_items set balance_refreshed_at = now()
   where user_id = p_user_id and item_id = any(p_item_ids)
     and plaid_env = p_plaid_env and product = 'transactions'
     and (balance_refreshed_at is null
          or balance_refreshed_at <= now() - make_interval(secs => greatest(coalesce(p_cooldown_seconds, 300), 60)))
  returning item_id;
$$;
revoke all on function public.claim_plaid_balance_refresh(uuid, text[], text, int) from public, anon, authenticated;
grant execute on function public.claim_plaid_balance_refresh(uuid, text[], text, int) to service_role;

-- An auth.users delete must never cascade a live Plaid credential away. The
-- application revokes each Item at Plaid and deletes its row first; a row
-- still present when the auth user is deleted (for example an Item linked
-- while the account was being deleted) now makes that delete fail instead,
-- so the credential survives and the deletion is retried. RESTRICT is
-- checked by the foreign key itself: a concurrent insert takes a key-share
-- lock on the auth.users row, so insert and delete serialize and one of them
-- fails; there is no window in which both succeed.
-- Drop whichever foreign key plaid_items.user_id has today, by lookup rather
-- than by assumed name, so a differently named cascade cannot survive beside
-- the restrict one.
do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public.plaid_items'::regclass and con.contype = 'f'
       and con.confrelid = 'auth.users'::regclass
  loop
    execute format('alter table public.plaid_items drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.plaid_items add constraint plaid_items_user_id_fkey
  foreign key (user_id) references auth.users (id) on delete restrict;
drop trigger if exists plaid_items_cascade_guard on public.plaid_items;
drop function if exists public.guard_plaid_item_cascade();

revoke all on function public.plaid_env_from_access_token(text) from public, anon, authenticated;
grant execute on function public.plaid_env_from_access_token(text) to service_role;

commit;

-- Postflight (read-only). Expect no row with plaid_env NULL or 'development';
-- resolve any before enabling account deletion on the new application.
--   select plaid_env, product, count(*) from public.plaid_items group by 1, 2 order by 1, 2;
