-- Stripe customer per account, the per-account checkout reservation, and
-- ordered entitlement writes (record_stripe_entitlement, at the end).
-- Run once in the Supabase SQL editor, after billing_entitlements.sql and
-- before taking Stripe Checkout live. Safe to re-run. Until it exists,
-- /api/billing/checkout answers 503 rather than creating a session it cannot
-- guard, and the webhook answers 500 so Stripe retries until it is applied.
--
-- Why a separate table: billing_entitlements only gets a row once a webhook
-- delivers a subscription (its tier is NOT NULL). The customer has to be
-- known before that, so a delayed webhook and a second checkout attempt both
-- find the same customer, and so the server can read that customer's current
-- subscriptions from Stripe.
--
-- The lease serializes checkout creation for one account. A request holding
-- it expires every other open Checkout Session for the customer before it
-- creates its own, so two tabs choosing different plans cannot both complete.
--
-- Service-role only: RLS on, no policies, functions not executable by
-- anon/authenticated.

create table if not exists public.billing_customers (
  user_id uuid primary key references auth.users (id) on delete cascade,
  stripe_customer_id text unique,
  checkout_lease_token uuid,
  checkout_lease_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.billing_customers enable row level security;

-- Grants the lease when none is held or the held one has expired. Returns one
-- row: whether it was granted and the stored customer id (null until set).
create or replace function public.reserve_billing_checkout(
  p_user_id uuid, p_token uuid, p_lease_seconds int default 60
) returns table (out_granted boolean, out_customer_id text)
language plpgsql security definer set search_path = public as $$
declare v_customer text;
begin
  insert into billing_customers (user_id) values (p_user_id)
    on conflict (user_id) do nothing;
  -- The row lock taken by this UPDATE arbitrates concurrent requests: the
  -- second waits, then re-evaluates the WHERE against the new lease.
  update billing_customers set
      checkout_lease_token = p_token,
      checkout_lease_expires_at = now() + make_interval(secs => greatest(p_lease_seconds, 5)),
      updated_at = now()
    where user_id = p_user_id
      and (checkout_lease_token is null or checkout_lease_expires_at is null
           or checkout_lease_expires_at < now())
    returning stripe_customer_id into v_customer;
  if found then
    out_granted := true;
    out_customer_id := v_customer;
  else
    out_granted := false;
    select stripe_customer_id into out_customer_id from billing_customers where user_id = p_user_id;
  end if;
  return next;
end;
$$;

-- Records the customer once, only by the lease holder, never replacing one.
create or replace function public.set_billing_customer(
  p_user_id uuid, p_token uuid, p_customer_id text
) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update billing_customers set stripe_customer_id = p_customer_id, updated_at = now()
    where user_id = p_user_id and checkout_lease_token = p_token
      and checkout_lease_expires_at >= now()
      and (stripe_customer_id is null or stripe_customer_id = p_customer_id);
  return found;
end;
$$;

-- Confirms the caller still holds the lease and extends it, immediately
-- before Stripe is asked to create the session. A request that outlived its
-- lease (another request now holds it) gets false and must not create one.
create or replace function public.extend_billing_checkout(
  p_user_id uuid, p_token uuid, p_lease_seconds int default 60
) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update billing_customers set
      checkout_lease_expires_at = now() + make_interval(secs => greatest(p_lease_seconds, 5)),
      updated_at = now()
    where user_id = p_user_id and checkout_lease_token = p_token
      and checkout_lease_expires_at >= now();
  return found;
end;
$$;

create or replace function public.release_billing_checkout(p_user_id uuid, p_token uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update billing_customers set checkout_lease_token = null, checkout_lease_expires_at = null, updated_at = now()
    where user_id = p_user_id and checkout_lease_token = p_token;
end;
$$;

revoke all on function public.reserve_billing_checkout(uuid, uuid, int) from public, anon, authenticated;
revoke all on function public.set_billing_customer(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.extend_billing_checkout(uuid, uuid, int) from public, anon, authenticated;
revoke all on function public.release_billing_checkout(uuid, uuid) from public, anon, authenticated;
grant execute on function public.reserve_billing_checkout(uuid, uuid, int) to service_role;
grant execute on function public.set_billing_customer(uuid, uuid, text) to service_role;
grant execute on function public.extend_billing_checkout(uuid, uuid, int) to service_role;
grant execute on function public.release_billing_checkout(uuid, uuid) to service_role;

-- Ordered, atomic Stripe entitlement writes.
--
-- The webhook and the account read both record a subscription from Stripe's
-- current state, but two fetches can finish in the reverse order they were
-- issued. A plain read-then-upsert could then let an older "active" snapshot
-- overwrite a newer "canceled" one. This function decides under a per-account
-- lock, and refuses:
--   * any observation older than the one already stored, for any
--     subscription of the account;
--   * a live status for a subscription already recorded as terminal
--     (canceled / incomplete_expired never come back in Stripe);
--   * a terminal status for a DIFFERENT subscription while the stored one is
--     live (an old subscription's late deletion must not end the current plan).
alter table public.billing_entitlements
  add column if not exists stripe_observed_at timestamptz;

create or replace function public.record_stripe_entitlement(p_row jsonb, p_observed_at timestamptz)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_user uuid := (p_row->>'user_id')::uuid;
  v_sub text := p_row->>'stripe_subscription_id';
  v_status text := p_row->>'status';
  v_live text[] := array['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'];
  v_existing billing_entitlements%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('billing_entitlements:' || v_user::text, 0));
  select * into v_existing from billing_entitlements where user_id = v_user for update;
  if found then
    -- Any observation older than the stored one loses, whichever
    -- subscription it describes: a delayed snapshot of an old subscription
    -- must not replace a newer read of the current one.
    if v_existing.stripe_observed_at is not null and v_existing.stripe_observed_at > p_observed_at then
      return 'stale';
    end if;
    if v_existing.stripe_subscription_id is not distinct from v_sub then
      if not (v_existing.status = any(v_live)) and v_status = any(v_live) then
        return 'terminal_kept';
      end if;
    elsif v_existing.status = any(v_live) and not (v_status = any(v_live)) then
      return 'kept_live_subscription';
    end if;
  end if;
  insert into billing_entitlements (
    user_id, stripe_customer_id, stripe_subscription_id, tier, status,
    billing_interval, current_period_end, stripe_observed_at, updated_at
  ) values (
    v_user, p_row->>'stripe_customer_id', v_sub, p_row->>'tier', v_status,
    p_row->>'billing_interval', (p_row->>'current_period_end')::timestamptz, p_observed_at, now()
  ) on conflict (user_id) do update set
    stripe_customer_id = excluded.stripe_customer_id,
    stripe_subscription_id = excluded.stripe_subscription_id,
    tier = excluded.tier, status = excluded.status,
    billing_interval = excluded.billing_interval,
    current_period_end = excluded.current_period_end,
    stripe_observed_at = excluded.stripe_observed_at,
    updated_at = now();
  return 'recorded';
end;
$$;

revoke all on function public.record_stripe_entitlement(jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.record_stripe_entitlement(jsonb, timestamptz) to service_role;
