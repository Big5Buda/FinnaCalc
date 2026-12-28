begin;

create table public.alpaca_screener_snapshot (
    singleton boolean primary key default true check (singleton),
    session_date date not null,
    as_of timestamptz not null,
    feed text not null check (feed in ('iex', 'sip', 'delayed_sip'))
);

create table public.alpaca_screener_stock (
    symbol text primary key check (symbol ~ '^[A-Z][A-Z0-9]{0,7}([.-][A-Z0-9]{1,3})?$'),
    fund text not null check (fund in ('IWB', 'IWM')),
    fund_rank integer not null check (fund_rank between 1 and 1000),
    market_cap_usd numeric check (market_cap_usd > 0),
    shares_as_of date,
    market_cap_uses_live_price boolean not null,
    market_cap_category text generated always as (
        case when market_cap_usd is null then null
             when market_cap_usd < 2000000000 then 'small'
             when market_cap_usd < 10000000000 then 'mid'
             else 'large' end
    ) stored,
    price_usd numeric check (price_usd > 0),
    trade_at timestamptz,
    volume bigint check (volume >= 0),
    session_change_pct numeric,
    change_pct_1m numeric,
    change_pct_6m numeric,
    relative_volume_1m numeric check (relative_volume_1m >= 0),
    relative_volume_6m numeric check (relative_volume_6m >= 0),
    eps_ttm_usd numeric,
    pe_ttm numeric check (pe_ttm > 0),
    check ((price_usd is null) = (trade_at is null)),
    check ((market_cap_usd is null) = (shares_as_of is null)),
    check (not market_cap_uses_live_price or (market_cap_usd is not null and price_usd is not null)),
    check (pe_ttm is null or (eps_ttm_usd > 0 and price_usd is not null))
);

-- Operator-supplied equity catalog and SEC references, plus a replaceable
-- daily baseline. No raw bars or historical screener snapshots accumulate.
create table public.alpaca_screener_input (
    singleton boolean primary key default true check (singleton),
    as_of date not null,
    source text not null,
    equity_reference jsonb not null check (jsonb_typeof(equity_reference) = 'array')
);
create table public.alpaca_screener_baseline (
    singleton boolean primary key default true check (singleton),
    session_date date not null,
    feed text not null check (feed in ('iex', 'sip', 'delayed_sip')),
    symbols text[] not null,
    payload jsonb not null check (jsonb_typeof(payload) = 'array')
);

alter table public.alpaca_screener_input enable row level security;
alter table public.alpaca_screener_baseline enable row level security;
revoke all on public.alpaca_screener_input, public.alpaca_screener_baseline from public, anon, authenticated;
grant select, insert, update on public.alpaca_screener_input, public.alpaca_screener_baseline to service_role;

alter table public.alpaca_screener_snapshot enable row level security;
alter table public.alpaca_screener_stock enable row level security;
revoke all on public.alpaca_screener_snapshot, public.alpaca_screener_stock
    from public, anon, authenticated;
grant select, insert, update on public.alpaca_screener_snapshot to service_role;
grant select, insert, update, delete on public.alpaca_screener_stock to service_role;

create table public.alpaca_screener_lease (
    singleton boolean primary key default true check (singleton),
    token uuid not null,
    expires_at timestamptz not null
);
alter table public.alpaca_screener_lease enable row level security;
revoke all on public.alpaca_screener_lease from public, anon, authenticated;
grant select, insert, update, delete on public.alpaca_screener_lease to service_role;

create function public.alpaca_screener_claim(p_token uuid)
returns boolean language sql security invoker set search_path = ''
as $$
    with claimed as (
        insert into public.alpaca_screener_lease as existing (token, expires_at)
        values (p_token, now() + interval '5 minutes')
        on conflict (singleton) do update
        set token = excluded.token, expires_at = excluded.expires_at
        where existing.expires_at <= now()
        returning true
    )
    select exists (select from claimed);
$$;
revoke all on function public.alpaca_screener_claim(uuid) from public, anon, authenticated;
grant execute on function public.alpaca_screener_claim(uuid) to service_role;

-- One committed refresh replaces the cohort and all nine rankings together.
-- Lock the singleton through the upsert to reject overlapping late runs.
create function public.alpaca_screener_publish(
    p_session_date date, p_as_of timestamptz, p_feed text, p_rows jsonb
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
begin
    if jsonb_typeof(p_rows) is distinct from 'array' then
        raise exception 'Expected a screener row array';
    end if;
    if jsonb_array_length(p_rows) <> 2000 then
        raise exception 'Expected 2000 screener rows';
    end if;
    if (select count(distinct (item->>'fund', item->>'fund_rank'))
        from jsonb_array_elements(p_rows) as rows(item)) <> 2000 then
        raise exception 'Expected distinct positions within each Russell fund';
    end if;
    if not exists (select from jsonb_array_elements(p_rows) as rows(item)
        where item->>'price_usd' is not null) then
        raise exception 'Expected a current Alpaca price';
    end if;

    insert into public.alpaca_screener_snapshot as published (session_date, as_of, feed)
    values (p_session_date, p_as_of, p_feed)
    on conflict (singleton) do update
    set session_date = excluded.session_date, as_of = excluded.as_of, feed = excluded.feed
    where published.as_of < excluded.as_of;
    if not found then
        return false;
    end if;

    insert into public.alpaca_screener_stock (
        symbol, fund, fund_rank, market_cap_usd, shares_as_of, market_cap_uses_live_price, price_usd, trade_at, volume, session_change_pct,
        change_pct_1m, change_pct_6m, relative_volume_1m, relative_volume_6m, eps_ttm_usd, pe_ttm
    )
    select symbol, fund, fund_rank, market_cap_usd, shares_as_of, market_cap_uses_live_price, price_usd, trade_at, volume, session_change_pct,
        change_pct_1m, change_pct_6m, relative_volume_1m, relative_volume_6m, eps_ttm_usd, pe_ttm
    from jsonb_populate_recordset(null::public.alpaca_screener_stock, p_rows)
    on conflict (symbol) do update set
        fund = excluded.fund, fund_rank = excluded.fund_rank,
        market_cap_usd = excluded.market_cap_usd, shares_as_of = excluded.shares_as_of, market_cap_uses_live_price = excluded.market_cap_uses_live_price,
        price_usd = excluded.price_usd, trade_at = excluded.trade_at, volume = excluded.volume,
        session_change_pct = excluded.session_change_pct, change_pct_1m = excluded.change_pct_1m,
        change_pct_6m = excluded.change_pct_6m, relative_volume_1m = excluded.relative_volume_1m,
        relative_volume_6m = excluded.relative_volume_6m, eps_ttm_usd = excluded.eps_ttm_usd,
        pe_ttm = excluded.pe_ttm;

    delete from public.alpaca_screener_stock as stock
    where not exists (select from jsonb_array_elements(p_rows) as rows(item)
        where item->>'symbol' = stock.symbol);
    return true;
end;
$$;

revoke all on function public.alpaca_screener_publish(date, timestamptz, text, jsonb)
    from public, anon, authenticated;
grant execute on function public.alpaca_screener_publish(date, timestamptz, text, jsonb) to service_role;

create view public.alpaca_screener_market_movers with (security_invoker = true) as
    select 'most_active' as category, ranked.* from (
        select * from public.alpaca_screener_stock where volume > 0
        order by volume desc, symbol collate "C" limit 3
    ) as ranked
    union all
    select 'gainer' as category, ranked.* from (
        select * from public.alpaca_screener_stock where session_change_pct > 0
        order by session_change_pct desc, symbol collate "C" limit 3
    ) as ranked
    union all
    select 'loser' as category, ranked.* from (
        select * from public.alpaca_screener_stock where session_change_pct < 0
        order by session_change_pct asc, symbol collate "C" limit 3
    ) as ranked;

revoke all on public.alpaca_screener_market_movers from public, anon, authenticated;
grant select on public.alpaca_screener_market_movers to service_role;

commit;
