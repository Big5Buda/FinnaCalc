-- Apply as postgres before enabling the new Budget Analysis client.
-- The structured snapshot is never written. Only screened responses are
-- retained for the existing 30-day AI response window.
begin;

create table if not exists public.budget_report_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  time_zone text not null,
  first_free_at timestamptz,
  manual_at timestamptz,
  manual_request uuid,
  last_quick_at timestamptz,
  last_budget_hash text,
  lease_id uuid,
  lease_until timestamptz,
  lease_mode text,
  lease_key text,
  lease_budget_hash text,
  lease_request uuid,
  lease_depth text,
  prepared_answer text,
  prepared_audit jsonb
);

create table if not exists public.budget_report_results (
  user_id uuid not null references public.budget_report_access(user_id) on delete cascade,
  cache_key text not null,
  request_id uuid not null,
  lease_id uuid not null,
  depth text not null,
  created_at timestamptz not null,
  answer text not null,
  first_free boolean not null,
  primary key (user_id, cache_key)
);

alter table public.budget_report_access
  add column if not exists last_report_at timestamptz,
  add column if not exists lease_context text,
  add column if not exists observed_budgets jsonb not null default '{}'::jsonb;
update public.budget_report_access as access set last_report_at = greatest(
  access.last_quick_at, (select max(created_at) from public.budget_report_results where user_id = access.user_id)
) where access.last_report_at is null;

-- Independent of AI use and response retention. Only the receipt and billing
-- mirrors write these proofs. A canceled account keeps its lifetime history.
create table if not exists public.budget_report_subscribers (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.budget_report_subscribers enable row level security;
revoke all on public.budget_report_subscribers from public, anon, authenticated;

create or replace function public.record_budget_report_subscriber()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  qualifying boolean;
begin
  if tg_table_name = 'apple_subscription_entitlements' then
    qualifying := new.tier in ('plus', 'pro');
    if tg_op = 'UPDATE' then qualifying := qualifying or old.tier in ('plus', 'pro'); end if;
  else
    qualifying := new.tier in ('plus', 'pro') and new.stripe_subscription_id is not null
      and new.status in ('active', 'trialing', 'past_due', 'unpaid', 'paused');
    if tg_op = 'UPDATE' then
      qualifying := qualifying or (old.tier in ('plus', 'pro') and old.stripe_subscription_id is not null
        and old.status in ('active', 'trialing', 'past_due', 'unpaid', 'paused'));
    end if;
  end if;
  if qualifying then
    perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 731779));
    insert into public.budget_report_subscribers(user_id) values (new.user_id) on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.record_budget_report_subscriber() from public, anon, authenticated;
drop trigger if exists budget_report_subscriber on public.apple_subscription_entitlements;
create trigger budget_report_subscriber after insert or update on public.apple_subscription_entitlements
  for each row execute function public.record_budget_report_subscriber();
drop trigger if exists budget_report_subscriber on public.billing_entitlements;
create trigger budget_report_subscriber after insert or update on public.billing_entitlements
  for each row execute function public.record_budget_report_subscriber();

-- A legacy Stripe mirror overwritten by an unproven cancellation cannot
-- distinguish prior admission from an abandoned checkout. Verified Deep
-- results also establish prior budgeting access while they are retained.
insert into public.budget_report_subscribers(user_id)
select user_id from public.budget_report_results where depth = 'deep'
union
select user_id from public.apple_subscription_entitlements where tier in ('plus', 'pro')
union
select user_id from public.billing_entitlements where tier in ('plus', 'pro') and stripe_subscription_id is not null
  and status in ('active', 'trialing', 'past_due', 'unpaid', 'paused')
on conflict do nothing;

create or replace function public.budget_report_had_subscription(p_user uuid)
returns boolean language sql security definer set search_path = ''
as $$ select exists (select 1 from public.budget_report_subscribers where user_id = p_user) $$;
revoke all on function public.budget_report_had_subscription(uuid) from public, anon, authenticated;

create index if not exists budget_report_results_expiration
  on public.budget_report_results(created_at);
alter table public.budget_report_access enable row level security;
alter table public.budget_report_results enable row level security;
revoke all on public.budget_report_access, public.budget_report_results from public, anon, authenticated;

drop function if exists public.claim_budget_report(uuid, uuid, uuid, text, text, text, text, text, boolean);
create or replace function public.claim_budget_report(
  p_user uuid, p_lease uuid, p_request uuid, p_key text, p_budget_hash text,
  p_depth text, p_trigger text, p_timezone text, p_paid boolean, p_context text default 'legacy'
) returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC'
as $$
declare
  state public.budget_report_access%rowtype;
  cached public.budget_report_results%rowtype;
  stamp timestamptz;
  local_time timestamp;
  sunday timestamp;
  mode text;
  subscriber boolean;
  available boolean;
  previous_hash text;
begin
  if p_depth not in ('quick', 'deep') or p_trigger not in ('open', 'manual', 'legacy')
      or (p_depth = 'deep' and not p_paid) then
    raise exception 'Invalid budget report request';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user::text, 731779));
  insert into public.budget_report_access(user_id, time_zone)
  values (p_user, case when exists (
    select 1 from pg_catalog.pg_timezone_names as zones where zones.name = p_timezone
  ) then p_timezone else 'UTC' end)
  on conflict (user_id) do nothing;

  select * into strict state from public.budget_report_access
    where user_id = p_user for update;
  stamp := clock_timestamp();
  subscriber := public.budget_report_had_subscription(p_user);
  available := state.manual_at is null and not subscriber;

  -- Compatible with older app builds that sent neither trigger nor request metadata.
  if p_trigger = 'legacy' then
    p_trigger := case when state.last_report_at is null then 'open' else 'manual' end;
  end if;

  if not p_paid and p_trigger = 'manual' and state.last_report_at is not null
      and not available and (subscriber or state.manual_request is distinct from p_request) then
    return jsonb_build_object('status', 'spent', 'manualAvailable', false);
  end if;

  select * into cached from public.budget_report_results
    where user_id = p_user and cache_key = p_key and created_at >= stamp - interval '30 days';
  if found and (p_paid or p_trigger <> 'manual' or available or cached.request_id = p_request) then
    return jsonb_build_object('status', 'cached', 'answer', cached.answer,
      'generatedAt', cached.created_at, 'manualAvailable', available,
      'firstFreeReport', available and cached.first_free and cached.request_id = p_request);
  end if;

  -- An exact replay may recover a response but never authorizes a different budget.
  if not p_paid and p_trigger = 'manual' and state.last_report_at is not null and not available then
    return jsonb_build_object('status', 'spent', 'manualAvailable', false);
  end if;
  if state.lease_until > stamp then
    if state.lease_request = p_request and state.lease_key = p_key and state.prepared_answer is not null then
      return jsonb_build_object('status', 'prepared', 'lease', state.lease_id, 'manualAvailable', available);
    end if;
    return jsonb_build_object('status', 'busy', 'manualAvailable', available);
  end if;

  if p_trigger = 'open' and state.last_report_at is not null then
    previous_hash := state.observed_budgets->>p_context;
    if previous_hash is null then
      update public.budget_report_access
        set observed_budgets = observed_budgets || jsonb_build_object(p_context, p_budget_hash)
        where user_id = p_user;
    end if;
    local_time := stamp at time zone state.time_zone;
    sunday := date_trunc('day', local_time) - extract(dow from local_time) * interval '1 day' + interval '9 hours';
    if sunday > local_time then sunday := sunday - interval '7 days'; end if;
    if state.last_report_at >= (sunday at time zone state.time_zone)
        or previous_hash is null or previous_hash = p_budget_hash then
      return jsonb_build_object('status', 'deferred', 'manualAvailable', available,
        'observationUpdated', previous_hash is null);
    end if;
  end if;

  mode := case when p_paid then 'paid'
    when state.last_report_at is null then 'initial'
    when p_trigger = 'manual' then 'manual' else 'weekly' end;

  update public.budget_report_access set lease_id = p_lease,
    lease_until = stamp + interval '2 minutes', lease_mode = mode, lease_key = p_key,
    lease_budget_hash = p_budget_hash, lease_context = p_context, lease_request = p_request, lease_depth = p_depth,
    prepared_answer = null, prepared_audit = null
    where user_id = p_user;
  return jsonb_build_object('status', 'claimed');
end;
$$;

create or replace function public.finish_budget_report(p_user uuid, p_lease uuid, p_answer text)
returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC'
as $$
declare
  state public.budget_report_access%rowtype;
  stamp timestamptz;
  first_free boolean;
  subscriber boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text, 731779));
  select * into state from public.budget_report_access where user_id = p_user for update;
  stamp := clock_timestamp();
  if not found or state.lease_id is distinct from p_lease or state.lease_until <= stamp then
    return jsonb_build_object('status', 'expired');
  end if;

  update public.budget_report_access set lease_id = null, lease_until = null,
    lease_mode = null, lease_key = null, lease_budget_hash = null, lease_context = null, lease_request = null,
    lease_depth = null, prepared_answer = null, prepared_audit = null where user_id = p_user;

  if p_answer is null or btrim(p_answer) = '' then
    return jsonb_build_object('status', 'released');
  end if;
  subscriber := public.budget_report_had_subscription(p_user);
  if state.lease_mode = 'manual' and subscriber then
    return jsonb_build_object('status', 'entitlement_changed');
  end if;
  first_free := state.lease_mode = 'initial' and state.first_free_at is null
    and state.manual_at is null and not subscriber;

  insert into public.budget_report_results(user_id, cache_key, request_id, lease_id, depth, created_at, answer, first_free)
  values (p_user, state.lease_key, state.lease_request, p_lease, state.lease_depth, stamp, p_answer, first_free)
  on conflict (user_id, cache_key) do update set
    request_id = excluded.request_id, lease_id = excluded.lease_id, created_at = excluded.created_at,
    answer = excluded.answer, first_free = excluded.first_free;

  update public.budget_report_access set
    first_free_at = case when first_free then stamp else first_free_at end,
    manual_at = case when state.lease_mode = 'manual' then stamp else manual_at end,
    manual_request = case when state.lease_mode = 'manual' then state.lease_request else manual_request end,
    last_report_at = stamp,
    observed_budgets = observed_budgets || jsonb_build_object(coalesce(state.lease_context, 'legacy'), state.lease_budget_hash),
    last_quick_at = case when state.lease_depth = 'quick' then stamp else last_quick_at end,
    last_budget_hash = case when state.lease_depth = 'quick' then state.lease_budget_hash else last_budget_hash end
    where user_id = p_user;

  return jsonb_build_object('status', 'complete', 'answer', p_answer, 'generatedAt', stamp,
    'firstFreeReport', first_free,
    'manualAvailable', state.manual_at is null and state.lease_mode <> 'manual' and not subscriber);
end;
$$;

create or replace function public.prepare_budget_report(
  p_user uuid, p_lease uuid, p_answer text, p_audit jsonb
) returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC'
as $$
declare
  available boolean;
begin
  update public.budget_report_access
    set prepared_answer = p_answer, prepared_audit = p_audit,
      lease_until = clock_timestamp() + interval '2 minutes'
    where user_id = p_user and lease_id = p_lease and lease_until > clock_timestamp()
      and prepared_answer is null and nullif(btrim(p_answer), '') is not null
    returning manual_at is null and not public.budget_report_had_subscription(p_user) into available;
  if not found then return jsonb_build_object('status', 'expired'); end if;
  return jsonb_build_object('status', 'prepared', 'lease', p_lease, 'manualAvailable', available);
end;
$$;

create or replace function public.accept_budget_report(
  p_user uuid, p_lease uuid, p_request uuid, p_paid boolean
) returns jsonb
language plpgsql security definer set search_path = '' set timezone = 'UTC'
as $$
declare
  state public.budget_report_access%rowtype;
  cached public.budget_report_results%rowtype;
  result jsonb;
  available boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text, 731779));
  select * into state from public.budget_report_access where user_id = p_user for update;
  if not found then return jsonb_build_object('status', 'expired'); end if;
  available := state.manual_at is null and not public.budget_report_had_subscription(p_user);
  if state.lease_id = p_lease and state.lease_request = p_request and state.prepared_answer is not null then
    -- A paid quick or deep lease cannot be accepted after losing the plan.
    if state.lease_mode = 'paid' and not p_paid then
      perform public.finish_budget_report(p_user, p_lease, null);
      return jsonb_build_object('status', 'entitlement_changed');
    end if;
    if p_paid and state.lease_mode <> 'paid' then
      update public.budget_report_access set lease_mode = 'paid' where user_id = p_user;
    end if;
    result := public.finish_budget_report(p_user, p_lease, state.prepared_answer);
    if result->>'status' = 'complete' then
      return result || jsonb_build_object('audit', state.prepared_audit);
    end if;
    return result;
  end if;
  select * into cached from public.budget_report_results
    where user_id = p_user and lease_id = p_lease and request_id = p_request
      and created_at >= clock_timestamp() - interval '30 days';
  if found then
    -- A successful deep report cannot be replayed after downgrading.
    if cached.depth = 'deep' and not p_paid then return jsonb_build_object('status', 'expired'); end if;
    return jsonb_build_object('status', 'cached', 'answer', cached.answer,
      'generatedAt', cached.created_at, 'manualAvailable', available,
      'firstFreeReport', available and cached.first_free);
  end if;
  return jsonb_build_object('status', 'expired');
end;
$$;

revoke all on function public.claim_budget_report(uuid, uuid, uuid, text, text, text, text, text, boolean, text)
  from public, anon, authenticated;
revoke all on function public.finish_budget_report(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.prepare_budget_report(uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.accept_budget_report(uuid, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.claim_budget_report(uuid, uuid, uuid, text, text, text, text, text, boolean, text)
  to service_role;
grant execute on function public.finish_budget_report(uuid, uuid, text) to service_role;
grant execute on function public.prepare_budget_report(uuid, uuid, text, jsonb) to service_role;
grant execute on function public.accept_budget_report(uuid, uuid, uuid, boolean) to service_role;

-- The app will never serve expired responses even if cleanup is delayed.
-- Retention is independent of the permanent (until account deletion) quota.
create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule(
  'budget-report-cache-retention-30-days', '7 * * * *',
  $job$
    delete from public.budget_report_results where created_at < now() - interval '720 hours';
    update public.budget_report_access set prepared_answer = null, prepared_audit = null
      where prepared_answer is not null and lease_until <= now();
  $job$
);

commit;
