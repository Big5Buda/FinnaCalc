-- Finazon public instrument data only. Never insert account or Schwab data.
create table if not exists public.market_endpoint_budget (
    endpoint text primary key,
    calls timestamptz[] not null default '{}',
    cooldown_until timestamptz
);
create table if not exists public.market_acquisition_cache (
    endpoint text not null references public.market_endpoint_budget(endpoint),
    cache_key text not null,
    value jsonb,
    expires_at timestamptz,
    retain_until timestamptz,
    lease uuid,
    lease_until timestamptz,
    primary key (endpoint, cache_key)
);
alter table public.market_endpoint_budget enable row level security;
alter table public.market_acquisition_cache enable row level security;
revoke all on public.market_endpoint_budget, public.market_acquisition_cache from public, anon, authenticated;

-- Anonymous market demand only. Keys are the same public request hashes
-- used by the acquisition cache; no user ID or broker scope enters the queue.
create table if not exists public.market_acquisition_waiter (
    endpoint text not null references public.market_endpoint_budget(endpoint),
    cache_key text not null,
    priority integer not null,
    queued_at timestamptz not null,
    seen_at timestamptz not null,
    primary key (endpoint, cache_key)
);
alter table public.market_acquisition_waiter enable row level security;
revoke all on public.market_acquisition_waiter from public, anon, authenticated;

-- Optional arguments preserve the older named RPC requests after upgrade.
drop function if exists public.market_acquire(text,text,uuid,integer);
drop function if exists public.market_acquire(text,text,uuid,integer,integer);
create or replace function public.market_acquire(p_endpoint text, p_key text, p_lease uuid,
    p_limit integer, p_total_limit integer default 24, p_priority integer default 2)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    ceiling integer;
    stamp timestamptz;
    budget public.market_endpoint_budget;
    total public.market_endpoint_budget;
    cached public.market_acquisition_cache;
    retry_at timestamptz;
    demand_priority integer;
    waiting public.market_acquisition_waiter;
    remaining integer;
    ahead integer;
begin
    ceiling := case p_endpoint when 'price' then 50 when 'ticker_snapshot' then 1
        when 'time_series' then 20 when 'tickers' then 16 else 0 end;
    if ceiling = 0 or p_limit is null or p_limit < 1 or p_limit > ceiling
       or p_total_limit is null or p_total_limit < 1 or p_total_limit > 87
       or p_priority is null or p_priority not between 0 and 2
       or p_lease is null or p_key is null or p_key !~ '^[0-9a-f]{64}$' then return '{"status":"denied"}'; end if;
    insert into public.market_endpoint_budget(endpoint) values ('finazon-total') on conflict do nothing;
    select * into total from public.market_endpoint_budget where endpoint = 'finazon-total' for update;
    insert into public.market_endpoint_budget(endpoint) values (p_endpoint) on conflict do nothing;
    select * into budget from public.market_endpoint_budget where endpoint = p_endpoint for update;
    stamp := clock_timestamp();
    delete from public.market_acquisition_cache where endpoint = p_endpoint
       and coalesce(lease_until, '-infinity') <= stamp and coalesce(retain_until, '-infinity') <= stamp;
    select * into cached from public.market_acquisition_cache where endpoint = p_endpoint and cache_key = p_key;
    if cached.expires_at > stamp then
        delete from public.market_acquisition_waiter where endpoint=p_endpoint and cache_key=p_key;
        return jsonb_build_object('status','hit','value',cached.value);
    end if;
    if cached.lease_until > stamp then
        if cached.retain_until > stamp then return jsonb_build_object('status','stale','value',cached.value); end if;
        return jsonb_build_object('status','busy','retryAt',extract(epoch from cached.lease_until));
    end if;
    select coalesce(array_agg(t), '{}') into budget.calls from unnest(budget.calls) t where t > stamp - interval '60 seconds';
    select coalesce(array_agg(t), '{}') into total.calls from unnest(total.calls) t where t > stamp - interval '60 seconds';
    remaining := least(p_limit - cardinality(budget.calls), p_total_limit - cardinality(total.calls));
    demand_priority := case when p_endpoint='time_series' then p_priority else 2 end;
    delete from public.market_acquisition_waiter where endpoint=p_endpoint and seen_at < stamp - interval '80 seconds';
    select * into waiting from public.market_acquisition_waiter where endpoint=p_endpoint and cache_key=p_key;
    -- Priority only reserves otherwise available capacity. Within a class,
    -- an existing queued symbol holds its place when another user joins it.
    select count(*) into ahead from public.market_acquisition_waiter q
        where q.endpoint=p_endpoint and q.cache_key<>p_key
        and (q.priority > greatest(demand_priority,waiting.priority)
             or (q.priority=greatest(demand_priority,waiting.priority) and q.queued_at <= coalesce(waiting.queued_at,stamp)));
    if remaining <= ahead or budget.cooldown_until > stamp or total.cooldown_until > stamp then
        if waiting.endpoint is not null or (select count(*) from public.market_acquisition_waiter q where q.endpoint=p_endpoint) < 256 then
            insert into public.market_acquisition_waiter as q values (p_endpoint,p_key,demand_priority,stamp,stamp)
                on conflict(endpoint,cache_key) do update set seen_at=excluded.seen_at,
                priority=greatest(q.priority,excluded.priority);
        end if;
        -- Lower demand ceilings can require several credits to expire.
        retry_at := greatest(stamp + case when remaining > 0 then interval '5 seconds' else interval '0 seconds' end,
            budget.cooldown_until, total.cooldown_until,
            (select t + interval '60 seconds' from unnest(budget.calls) t order by t
                offset greatest(0,cardinality(budget.calls)-p_limit) limit
                (case when cardinality(budget.calls)>=p_limit then 1 else 0 end)),
            (select t + interval '60 seconds' from unnest(total.calls) t order by t
                offset greatest(0,cardinality(total.calls)-p_total_limit) limit
                (case when cardinality(total.calls)>=p_total_limit then 1 else 0 end)));
        if cached.retain_until > stamp then return jsonb_build_object('status','stale','value',cached.value,'retryAt',extract(epoch from retry_at)); end if;
        return jsonb_build_object('status','limited','retryAt',extract(epoch from retry_at));
    end if;
    delete from public.market_acquisition_waiter where endpoint=p_endpoint and cache_key=p_key;
    update public.market_endpoint_budget set calls = array_append(budget.calls, stamp) where endpoint = p_endpoint;
    update public.market_endpoint_budget set calls = array_append(total.calls, stamp) where endpoint = 'finazon-total';
    insert into public.market_acquisition_cache(endpoint,cache_key,lease,lease_until)
       values (p_endpoint,p_key,p_lease,stamp + interval '20 seconds')
       on conflict (endpoint,cache_key) do update set lease=excluded.lease, lease_until=excluded.lease_until;
    return jsonb_build_object('status','claimed','value',case when cached.retain_until > stamp then cached.value end);
end $$;

create or replace function public.market_finish(p_endpoint text, p_key text, p_lease uuid, p_value jsonb,
    p_ttl integer, p_retain integer, p_cooldown integer)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare
    stamp timestamptz := clock_timestamp();
begin
    if p_cooldown > 0 then
        perform 1 from public.market_endpoint_budget where endpoint = 'finazon-total' for update;
    end if;
    perform 1 from public.market_endpoint_budget where endpoint = p_endpoint for update;
    if not exists (select 1 from public.market_acquisition_cache where endpoint = p_endpoint and cache_key = p_key
        and lease = p_lease and lease_until > stamp) then return false; end if;
    if p_cooldown > 0 then
        update public.market_endpoint_budget set cooldown_until =
            greatest(cooldown_until, stamp + make_interval(secs => least(900,p_cooldown))) where endpoint in (p_endpoint, 'finazon-total');
    end if;
    if p_value is null or p_ttl < 1 or p_retain < p_ttl or p_retain > 172800 or pg_column_size(p_value) > 300000 then
        update public.market_acquisition_cache set lease=null, lease_until=null where endpoint=p_endpoint and cache_key=p_key;
    else
        update public.market_acquisition_cache set value=p_value, expires_at=stamp + make_interval(secs => p_ttl),
            retain_until=stamp + make_interval(secs => p_retain), lease=null, lease_until=null
            where endpoint=p_endpoint and cache_key=p_key;
    end if;
    return true;
end $$;

revoke execute on function public.market_acquire(text,text,uuid,integer,integer,integer) from public, anon, authenticated;
revoke execute on function public.market_finish(text,text,uuid,jsonb,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.market_acquire(text,text,uuid,integer,integer,integer) to service_role;
grant execute on function public.market_finish(text,text,uuid,jsonb,integer,integer,integer) to service_role;

-- Batched read-through lookup never consumes upstream budget. A caller may
-- decide not to refresh a stale row, and its original timestamps are returned.
create or replace function public.market_read(p_endpoint text, p_keys text[])
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select coalesce(jsonb_object_agg(cache_key,value), '{}'::jsonb)
    from public.market_acquisition_cache
    where endpoint = p_endpoint and cardinality(p_keys) <= 120
      and cache_key = any(p_keys) and retain_until > statement_timestamp()
      and value is not null
$$;

-- Index fed by a bounded operator-only Finazon catalog importer. Keep serving
-- current exact rows during a rolling import, with expiry for retired tickers.
create table if not exists public.market_equity_reference (
    symbol text primary key,
    name text not null,
    exchange text not null,
    asset_type text not null,
    currency text not null,
    retained_until timestamptz not null
);
alter table public.market_equity_reference enable row level security;
revoke all on public.market_equity_reference from public, anon, authenticated;

create or replace function public.market_reference_ingest(p_rows jsonb, p_retention integer)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
    written integer;
begin
    if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 1000
        or p_retention is null or p_retention < 1 or p_retention > 172800 then return 0; end if;
    delete from public.market_equity_reference where retained_until <= statement_timestamp();
    insert into public.market_equity_reference(symbol,name,exchange,asset_type,currency,retained_until)
    select symbol, min(name), min(exchange), min("assetType"), 'USD',
        statement_timestamp() + make_interval(secs => p_retention)
    from jsonb_to_recordset(p_rows) as r(symbol text,name text,exchange text,"assetType" text)
    where symbol ~ '^[A-Z][A-Z0-9]{0,6}([.-][A-Z0-9]{1,3})?$'
        and length(name) between 1 and 256 and length(exchange) between 1 and 32
        and length("assetType") between 1 and 64
    group by symbol
    having count(distinct (name,exchange,"assetType")) = 1
    on conflict (symbol) do update set name=excluded.name, exchange=excluded.exchange,
        asset_type=excluded.asset_type, retained_until=excluded.retained_until;
    get diagnostics written = row_count;
    return written;
end $$;

create or replace function public.market_reference(p_symbols text[], p_search text)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select coalesce(jsonb_agg(jsonb_build_object('symbol',symbol,'name',name,'exchange',exchange,'assetType',asset_type)), '[]'::jsonb)
    from (
        select symbol, name, exchange, asset_type from public.market_equity_reference
        where retained_until > statement_timestamp() and (
            (p_search is null and cardinality(p_symbols) <= 120 and symbol = any(p_symbols)) or
            (length(p_search) between 1 and 48 and
                (strpos(symbol,upper(p_search)) > 0 or strpos(upper(name),upper(p_search)) > 0))
        )
        order by case when symbol = upper(p_search) then 0 when strpos(symbol,upper(p_search)) = 1 then 1
            when strpos(upper(name),upper(p_search)) = 1 then 2
            when strpos(upper(name),upper(p_search)) > 0 then 3 else 4 end, length(symbol),symbol
        limit case when p_search is null then 120 else 10 end
    ) rows
$$;

revoke execute on function public.market_read(text,text[]), public.market_reference_ingest(jsonb,integer),
    public.market_reference(text[],text) from public, anon, authenticated;
grant execute on function public.market_read(text,text[]), public.market_reference_ingest(jsonb,integer),
    public.market_reference(text[],text) to service_role;
