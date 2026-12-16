-- Alpaca Connect (OAuth) store. Run once in the Supabase SQL editor as
-- postgres, BEFORE setting the ALPACA_OAUTH_* environment variables. Safe to
-- re-run: tables are created if missing and functions are replaced in place.
--
-- Three tables, all service-role only (RLS enabled, no policies, grants
-- revoked from anon/authenticated). The app reaches them exclusively through
-- /api/alpaca/*, which resolves the user from a verified Supabase token and
-- never trusts a client-supplied user id.
--
--   alpaca_oauth_attempts  one row per "Connect Alpaca" tap. Holds a SHA-256
--                          hash of the OAuth state (never the state itself)
--                          and, between the provider callback and the app's
--                          authenticated finish call, the AES-256-GCM-encrypted
--                          authorization code. The code is cleared the moment a
--                          finish call takes it. Access tokens are never stored
--                          here: the code is exchanged only inside finish, so an
--                          abandoned attempt leaves at most an expired code.
--   alpaca_connections     at most one linked account per user per environment
--                          ('paper' or 'live'). token_ciphertext is AES-256-GCM
--                          ciphertext produced by the server with
--                          ALPACA_TOKEN_ENCRYPTION_KEY; the database never sees
--                          plaintext. attempt_id is the connection generation.
--   alpaca_paper_orders    idempotency ledger for paper orders, keyed by the
--                          provider account and the client order id.
--
-- Every race-sensitive transition (start, callback, finish, disconnect, order
-- claim) is a security-definer function that takes a per-(user, environment)
-- advisory lock, so an older attempt can never overwrite a newer connection and
-- a disconnect can never be undone by a late callback or finish.
--
-- Account deletion: every table cascades with auth.users. Alpaca documents no
-- token revocation endpoint, so nothing has to happen at the provider first.
begin;

create table if not exists public.alpaca_oauth_attempts (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  environment text not null check (environment in ('paper', 'live')),
  state_hash text not null unique check (state_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending' check (status in (
    'pending', 'exchanging', 'authorized', 'redeeming', 'redeemed',
    'denied', 'failed', 'expired', 'superseded', 'canceled')),
  failure_code text,
  code_ciphertext text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  check (code_ciphertext is null or status = 'authorized')
);
create index if not exists alpaca_oauth_attempts_user_env_idx
  on public.alpaca_oauth_attempts (user_id, environment, created_at desc);

create table if not exists public.alpaca_connections (
  user_id uuid not null references auth.users (id) on delete cascade,
  environment text not null check (environment in ('paper', 'live')),
  account_id text not null,
  account_number text,
  scope text not null,
  token_ciphertext text not null,
  attempt_id uuid not null,
  attempt_created_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'reconnect_required')),
  last_failure_code text,
  last_failure_at timestamptz,
  last_verified_at timestamptz,
  connected_at timestamptz not null default now(),
  constraint alpaca_connections_pkey primary key (user_id, environment)
);

create table if not exists public.alpaca_paper_orders (
  account_id text not null,
  client_order_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  qty text not null,
  payload_hash text not null,
  state text not null default 'submitting' check (state in ('submitting', 'submitted', 'rejected', 'conflict')),
  provider_order_id text,
  provider_status text,
  failure_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint alpaca_paper_orders_pkey primary key (account_id, client_order_id)
);
create index if not exists alpaca_paper_orders_user_idx on public.alpaca_paper_orders (user_id);

alter table public.alpaca_oauth_attempts enable row level security;
alter table public.alpaca_connections enable row level security;
alter table public.alpaca_paper_orders enable row level security;
revoke all on public.alpaca_oauth_attempts, public.alpaca_connections, public.alpaca_paper_orders
  from public, anon, authenticated;
grant all on public.alpaca_oauth_attempts, public.alpaca_connections, public.alpaca_paper_orders
  to service_role;

create or replace function public.alpaca_lock(p_user_id uuid, p_environment text)
returns void language sql set search_path = public as $$
  select pg_advisory_xact_lock(hashtextextended('alpaca:' || p_user_id::text || ':' || p_environment, 0));
$$;

-- A new attempt supersedes every unfinished older attempt for the same user
-- and environment and clears any code an older callback stored. It also
-- expires this user's stale attempts and forgets attempts older than a day.
create or replace function public.alpaca_begin_attempt(
  p_attempt_id uuid, p_user_id uuid, p_environment text, p_state_hash text, p_ttl_seconds integer
) returns void language plpgsql security definer set search_path = public as $$
begin
  if p_environment not in ('paper', 'live') then raise exception 'alpaca_invalid_environment'; end if;
  if p_ttl_seconds < 60 or p_ttl_seconds > 1800 then raise exception 'alpaca_invalid_ttl'; end if;
  perform public.alpaca_lock(p_user_id, p_environment);
  update public.alpaca_oauth_attempts
     set status = 'superseded', code_ciphertext = null, updated_at = now()
   where user_id = p_user_id and environment = p_environment
     and status in ('pending', 'exchanging', 'authorized', 'redeeming');
  update public.alpaca_oauth_attempts
     set status = 'expired', code_ciphertext = null, updated_at = now()
   where user_id = p_user_id and expires_at <= now()
     and status in ('pending', 'exchanging', 'authorized', 'redeeming');
  delete from public.alpaca_oauth_attempts
   where user_id = p_user_id and created_at < now() - interval '1 day';
  insert into public.alpaca_oauth_attempts (id, user_id, environment, state_hash, expires_at)
  values (p_attempt_id, p_user_id, p_environment, p_state_hash, now() + make_interval(secs => p_ttl_seconds));
end;
$$;

-- Single use: only a pending, unexpired attempt moves to 'exchanging'. A
-- replayed state returns outcome 'used'.
create or replace function public.alpaca_claim_callback(p_state_hash text)
returns table (attempt_id uuid, user_id uuid, environment text, outcome text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  a public.alpaca_oauth_attempts%rowtype;
begin
  select * into a from public.alpaca_oauth_attempts t where t.state_hash = p_state_hash for update;
  if not found then return; end if;
  if a.status <> 'pending' then
    return query select a.id, a.user_id, a.environment, 'used'::text;
    return;
  end if;
  if a.expires_at <= now() then
    update public.alpaca_oauth_attempts set status = 'expired', updated_at = now() where id = a.id;
    return query select a.id, a.user_id, a.environment, 'expired'::text;
    return;
  end if;
  update public.alpaca_oauth_attempts set status = 'exchanging', updated_at = now() where id = a.id;
  return query select a.id, a.user_id, a.environment, 'claimed'::text;
end;
$$;

-- Records the callback: the encrypted code ('authorized'), a provider denial
-- ('denied') or a malformed callback ('failed'). Applies only while the attempt
-- is still 'exchanging' (not superseded or canceled meanwhile).
create or replace function public.alpaca_complete_callback(
  p_attempt_id uuid, p_status text, p_failure_code text, p_code_ciphertext text
) returns boolean language plpgsql security definer set search_path = public as $$
declare
  a public.alpaca_oauth_attempts%rowtype;
begin
  if p_status not in ('authorized', 'denied', 'failed') then raise exception 'alpaca_invalid_status'; end if;
  if (p_status = 'authorized') <> (p_code_ciphertext is not null) then raise exception 'alpaca_invalid_callback'; end if;
  select * into a from public.alpaca_oauth_attempts where id = p_attempt_id;
  if not found then return false; end if;
  perform public.alpaca_lock(a.user_id, a.environment);
  update public.alpaca_oauth_attempts
     set status = p_status,
         failure_code = case when p_status = 'authorized' then null else p_failure_code end,
         code_ciphertext = p_code_ciphertext,
         updated_at = now()
   where id = p_attempt_id and status = 'exchanging';
  return found;
end;
$$;

-- First half of the authenticated finish. For the user who started the
-- attempt only. Outcomes:
--   exchange    the attempt moved to 'redeeming'; the returned code (cleared
--               from the row) must now be exchanged by the server
--   connected   this attempt already produced the current connection
--   pending     callback not received yet, or another finish is in flight
--   denied | failed | expired | superseded | canceled | not_found
create or replace function public.alpaca_begin_redeem(p_attempt_id uuid, p_user_id uuid)
returns table (outcome text, environment text, code_ciphertext text, account_id text, account_number text, failure_code text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  env text;
  a public.alpaca_oauth_attempts%rowtype;
  c public.alpaca_connections%rowtype;
begin
  select t.environment into env from public.alpaca_oauth_attempts t
   where t.id = p_attempt_id and t.user_id = p_user_id;
  if not found then
    return query select 'not_found'::text, null::text, null::text, null::text, null::text, null::text;
    return;
  end if;
  perform public.alpaca_lock(p_user_id, env);
  select * into a from public.alpaca_oauth_attempts t
   where t.id = p_attempt_id and t.user_id = p_user_id for update;

  if a.status = 'redeemed' then
    select * into c from public.alpaca_connections t where t.user_id = p_user_id and t.environment = env;
    if found and c.attempt_id = a.id then
      return query select 'connected'::text, env, null::text, c.account_id, c.account_number, null::text;
    else
      return query select 'superseded'::text, env, null::text, null::text, null::text, null::text;
    end if;
    return;
  end if;
  -- A finish that died mid-exchange may hold 'redeeming' for one extra minute.
  if (a.status in ('pending', 'exchanging', 'authorized') and a.expires_at <= now())
     or (a.status = 'redeeming' and a.expires_at + interval '1 minute' <= now()) then
    update public.alpaca_oauth_attempts set status = 'expired', code_ciphertext = null, updated_at = now() where id = a.id;
    return query select 'expired'::text, env, null::text, null::text, null::text, null::text;
    return;
  end if;
  if a.status in ('pending', 'exchanging', 'redeeming') then
    return query select 'pending'::text, env, null::text, null::text, null::text, null::text;
    return;
  end if;
  if a.status <> 'authorized' then
    return query select a.status, env, null::text, null::text, null::text, a.failure_code;
    return;
  end if;
  update public.alpaca_oauth_attempts
     set status = 'redeeming', code_ciphertext = null, updated_at = now()
   where id = a.id;
  return query select 'exchange'::text, env, a.code_ciphertext, null::text, null::text, null::text;
end;
$$;

-- Second half: stores the verified, encrypted token as the connection, only if
-- the attempt is still 'redeeming' and no newer attempt produced the current
-- connection. Outcomes: connected | superseded | canceled | expired | not_found.
create or replace function public.alpaca_finish_redeem(
  p_attempt_id uuid, p_user_id uuid, p_token_ciphertext text, p_scope text,
  p_account_id text, p_account_number text
) returns text language plpgsql security definer set search_path = public as $$
declare
  env text;
  a public.alpaca_oauth_attempts%rowtype;
  c public.alpaca_connections%rowtype;
begin
  if p_token_ciphertext is null or p_account_id is null or p_scope is null then
    raise exception 'alpaca_incomplete_authorization';
  end if;
  select t.environment into env from public.alpaca_oauth_attempts t
   where t.id = p_attempt_id and t.user_id = p_user_id;
  if not found then return 'not_found'; end if;
  perform public.alpaca_lock(p_user_id, env);
  select * into a from public.alpaca_oauth_attempts t
   where t.id = p_attempt_id and t.user_id = p_user_id for update;
  if a.status <> 'redeeming' then
    return case when a.status in ('superseded', 'canceled', 'expired') then a.status else 'superseded' end;
  end if;
  select * into c from public.alpaca_connections t where t.user_id = p_user_id and t.environment = env for update;
  if found and c.attempt_created_at > a.created_at then
    update public.alpaca_oauth_attempts set status = 'superseded', updated_at = now() where id = a.id;
    return 'superseded';
  end if;
  insert into public.alpaca_connections (
    user_id, environment, account_id, account_number, scope, token_ciphertext,
    attempt_id, attempt_created_at, status, last_failure_code, last_failure_at, last_verified_at, connected_at)
  values (p_user_id, env, p_account_id, p_account_number, p_scope, p_token_ciphertext,
    a.id, a.created_at, 'active', null, null, now(), now())
  on conflict on constraint alpaca_connections_pkey do update set
    account_id = excluded.account_id, account_number = excluded.account_number,
    scope = excluded.scope, token_ciphertext = excluded.token_ciphertext,
    attempt_id = excluded.attempt_id, attempt_created_at = excluded.attempt_created_at,
    status = 'active', last_failure_code = null, last_failure_at = null,
    last_verified_at = now(), connected_at = now();
  update public.alpaca_oauth_attempts set status = 'redeemed', updated_at = now() where id = a.id;
  return 'connected';
end;
$$;

-- Records a failed exchange or verification (the code is already gone).
create or replace function public.alpaca_fail_redeem(p_attempt_id uuid, p_user_id uuid, p_failure_code text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.alpaca_oauth_attempts
     set status = 'failed', failure_code = p_failure_code, updated_at = now()
   where id = p_attempt_id and user_id = p_user_id and status = 'redeeming';
end;
$$;

-- Local disconnect: removes the stored token and cancels every unfinished
-- attempt, so a late callback or finish cannot reconnect. Returns whether a
-- connection existed.
create or replace function public.alpaca_disconnect(p_user_id uuid, p_environment text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  removed boolean;
begin
  if p_environment not in ('paper', 'live') then raise exception 'alpaca_invalid_environment'; end if;
  perform public.alpaca_lock(p_user_id, p_environment);
  update public.alpaca_oauth_attempts
     set status = 'canceled', code_ciphertext = null, updated_at = now()
   where user_id = p_user_id and environment = p_environment
     and status in ('pending', 'exchanging', 'authorized', 'redeeming');
  delete from public.alpaca_connections where user_id = p_user_id and environment = p_environment;
  removed := found;
  return removed;
end;
$$;

-- Claims a paper order's idempotency slot, fenced to the connection generation
-- the request was validated against. Only the 'claimed' caller may POST to
-- Alpaca, so one client order id is submitted upstream at most once. Outcomes:
--   claimed           first sight of this (account, client order id): submit it
--   existing          same user and payload already recorded: reconcile by
--                     lookup only, never resubmit
--   conflict          another payload or another user already holds the id
--   stale_connection  the paper connection changed or was removed
create or replace function public.alpaca_claim_paper_order(
  p_user_id uuid, p_connection_attempt_id uuid, p_account_id text, p_client_order_id text,
  p_symbol text, p_side text, p_qty text, p_payload_hash text
) returns table (outcome text, state text, failure_code text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  o public.alpaca_paper_orders%rowtype;
begin
  perform public.alpaca_lock(p_user_id, 'paper');
  if not exists (select 1 from public.alpaca_connections c
      where c.user_id = p_user_id and c.environment = 'paper'
        and c.attempt_id = p_connection_attempt_id and c.account_id = p_account_id) then
    return query select 'stale_connection'::text, null::text, null::text;
    return;
  end if;
  insert into public.alpaca_paper_orders (account_id, client_order_id, user_id, symbol, side, qty, payload_hash)
  values (p_account_id, p_client_order_id, p_user_id, p_symbol, p_side, p_qty, p_payload_hash)
  on conflict on constraint alpaca_paper_orders_pkey do nothing;
  if found then
    return query select 'claimed'::text, 'submitting'::text, null::text;
    return;
  end if;
  select * into o from public.alpaca_paper_orders t
   where t.account_id = p_account_id and t.client_order_id = p_client_order_id for update;
  if o.user_id <> p_user_id or o.payload_hash <> p_payload_hash then
    return query select 'conflict'::text, o.state, o.failure_code;
    return;
  end if;
  return query select 'existing'::text, o.state, o.failure_code;
end;
$$;

revoke all on function public.alpaca_lock(uuid, text) from public, anon, authenticated;
revoke all on function public.alpaca_begin_attempt(uuid, uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.alpaca_claim_callback(text) from public, anon, authenticated;
revoke all on function public.alpaca_complete_callback(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.alpaca_begin_redeem(uuid, uuid) from public, anon, authenticated;
revoke all on function public.alpaca_finish_redeem(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.alpaca_fail_redeem(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.alpaca_disconnect(uuid, text) from public, anon, authenticated;
revoke all on function public.alpaca_claim_paper_order(uuid, uuid, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.alpaca_begin_attempt(uuid, uuid, text, text, integer) to service_role;
grant execute on function public.alpaca_claim_callback(text) to service_role;
grant execute on function public.alpaca_complete_callback(uuid, text, text, text) to service_role;
grant execute on function public.alpaca_begin_redeem(uuid, uuid) to service_role;
grant execute on function public.alpaca_finish_redeem(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.alpaca_fail_redeem(uuid, uuid, text) to service_role;
grant execute on function public.alpaca_disconnect(uuid, text) to service_role;
grant execute on function public.alpaca_claim_paper_order(uuid, uuid, text, text, text, text, text, text) to service_role;

commit;
