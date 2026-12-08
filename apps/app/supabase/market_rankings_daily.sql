-- Overnight Finazon daily rankings (GET /api/market-rankings?scope=finazon-daily).
-- Public instrument data only: no user ID, account, broker or session scope.
-- Additive: new tables and functions only. Apply after market_acquisition.sql.
-- Every gate starts off; docs/market-rankings-overnight.md is the runbook.

-- Single settings row. Operators change it with plain SQL updates.
create table if not exists public.market_ranking_settings (
    id boolean primary key default true check (id),
    scan_enabled boolean not null default false,
    serve_enabled boolean not null default false,
    cohort_cap integer not null default 750 check (cohort_cap between 100 and 750),
    streak_count integer not null default 0 check (streak_count >= 0),
    streak_session date,
    streak_cap integer,
    approved_target date,
    approved_cap integer,
    updated_at timestamptz not null default now()
);
insert into public.market_ranking_settings(id) values (true) on conflict do nothing;

-- Overridden only by the local SQL harness; production reads the real clock.
create or replace function public.market_ranking_clock() returns timestamptz
language sql volatile set search_path = public, pg_temp as $$ select clock_timestamp() $$;

-- A changed cap must requalify: the streak restarts whenever cohort_cap changes.
create or replace function public.market_ranking_settings_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
    if new.cohort_cap is distinct from old.cohort_cap then
        new.streak_count := 0;
        new.streak_session := null;
        new.streak_cap := null;
    end if;
    new.updated_at := now();
    return new;
end $$;
drop trigger if exists market_ranking_settings_guard on public.market_ranking_settings;
create trigger market_ranking_settings_guard before update on public.market_ranking_settings
    for each row execute function public.market_ranking_settings_guard();

-- One catalog import per target session, paged through the existing Finazon
-- tickers endpoint. Only eligible rows are kept: USD (filtered in the app),
-- COMMON_STOCK, a U.S. listing venue.
create table if not exists public.market_ranking_catalog_import (
    target date primary key,
    next_page integer not null default 0,
    eligible integer not null default 0,
    started_at timestamptz not null default now(),
    completed_at timestamptz,
    failed_at timestamptz,
    failure text
);
create table if not exists public.market_ranking_catalog_row (
    target date not null references public.market_ranking_catalog_import(target) on delete cascade,
    symbol text not null,
    name text not null,
    exchange text not null,
    ambiguous boolean not null default false,
    primary key (target, symbol)
);

-- Ordered cohort members [{symbol,name}], curated first. Reused as a prefix
-- when a later catalog refresh is incomplete.
create table if not exists public.market_ranking_cohort (
    id bigint generated always as identity primary key,
    source_target date not null,
    created_at timestamptz not null default now(),
    members jsonb not null
);

create table if not exists public.market_ranking_run (
    target date primary key,
    cohort_id bigint references public.market_ranking_cohort(id) on delete set null,
    cohort_source text not null check (cohort_source in ('fresh', 'reused')),
    cap integer not null,
    members integer not null,
    window_start timestamptz not null,
    deadline timestamptz not null,
    status text not null default 'collecting' check (status in ('collecting', 'published', 'missed')),
    created_at timestamptz not null default now(),
    finished_at timestamptz
);
create table if not exists public.market_ranking_item (
    target date not null references public.market_ranking_run(target) on delete cascade,
    symbol text not null,
    name text not null,
    position integer not null,
    status text not null default 'pending' check (status in ('pending', 'done', 'excluded')),
    evidence jsonb,
    reason text,
    transport_failures integer not null default 0,
    lease uuid,
    lease_until timestamptz,
    updated_at timestamptz not null default now(),
    primary key (target, symbol)
);
create index if not exists market_ranking_item_pending
    on public.market_ranking_item(target, position) where status = 'pending';

create table if not exists public.market_ranking_snapshot (
    target date primary key references public.market_ranking_run(target),
    payload jsonb not null,
    cap integer not null,
    members integer not null,
    measured integer not null,
    streak integer not null,
    published_at timestamptz not null default now()
);

alter table public.market_ranking_settings enable row level security;
alter table public.market_ranking_catalog_import enable row level security;
alter table public.market_ranking_catalog_row enable row level security;
alter table public.market_ranking_cohort enable row level security;
alter table public.market_ranking_run enable row level security;
alter table public.market_ranking_item enable row level security;
alter table public.market_ranking_snapshot enable row level security;
revoke all on public.market_ranking_settings, public.market_ranking_catalog_import, public.market_ranking_catalog_row,
    public.market_ranking_cohort, public.market_ranking_run, public.market_ranking_item, public.market_ranking_snapshot
    from public, anon, authenticated;

create or replace function public.market_ranking_state(p_target date)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select jsonb_build_object(
        'settings', (select to_jsonb(s) - 'id' from public.market_ranking_settings s where s.id),
        'run', (select to_jsonb(r) || jsonb_build_object('counts', (select jsonb_build_object(
                'pending', count(*) filter (where i.status = 'pending'),
                'done', count(*) filter (where i.status = 'done'),
                'excluded', count(*) filter (where i.status = 'excluded'),
                'transport', count(*) filter (where i.status = 'pending' and i.transport_failures > 0))
                from public.market_ranking_item i where i.target = r.target))
            from public.market_ranking_run r where r.target = p_target),
        'catalog', (select to_jsonb(c) from public.market_ranking_catalog_import c where c.target = p_target),
        'cohort', (select jsonb_build_object('id', k.id, 'sourceTarget', k.source_target, 'members', k.members)
            from public.market_ranking_cohort k order by k.id desc limit 1))
$$;

-- Runs past their deadline are misses: the streak restarts, the approved
-- snapshot stays. Before any promotion a missed trial above 500 drops the cap
-- to 500 in the same transaction so the next nights continue unattended.
create or replace function public.market_ranking_expire()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
    settings public.market_ranking_settings;
    missed integer;
    largest integer;
begin
    select * into settings from public.market_ranking_settings where id for update;
    with expired as (
        update public.market_ranking_run set status = 'missed', finished_at = public.market_ranking_clock()
        where status = 'collecting' and deadline <= public.market_ranking_clock()
        returning cap)
    select count(*), max(cap) into missed, largest from expired;
    if missed > 0 then
        update public.market_ranking_settings set streak_count = 0, streak_session = null, streak_cap = null,
            cohort_cap = case when settings.approved_target is null and largest > 500 and cohort_cap > 500
                then 500 else cohort_cap end
        where id;
    end if;
    return missed;
end $$;

create or replace function public.market_ranking_catalog_page(p_target date, p_page integer, p_rows jsonb,
    p_raw_count integer, p_page_size integer)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    progress public.market_ranking_catalog_import;
begin
    if p_target is null or p_page is null or p_page not between 0 and 63 or p_page_size is null
        or p_page_size not between 1 and 1000 or p_raw_count is null or p_raw_count not between 0 and p_page_size
        or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > p_raw_count then
        return null;
    end if;
    insert into public.market_ranking_catalog_import(target) values (p_target) on conflict do nothing;
    select * into progress from public.market_ranking_catalog_import where target = p_target for update;
    -- Idempotent: a page another tick already stored, or a closed import, changes nothing.
    if progress.completed_at is not null or progress.failed_at is not null or progress.next_page <> p_page then
        return to_jsonb(progress);
    end if;
    insert into public.market_ranking_catalog_row as c(target, symbol, name, exchange, ambiguous)
    select p_target, symbol, min(name), min(exchange), count(distinct (name, exchange)) > 1
    from jsonb_to_recordset(p_rows) as r(symbol text, name text, exchange text, "assetType" text)
    where "assetType" = 'COMMON_STOCK'
        and exchange = any (array['XNYS', 'XNAS', 'XNGS', 'XNMS', 'XNCM', 'XASE', 'ARCX', 'BATS'])
        and symbol ~ '^[A-Z][A-Z0-9]{0,6}([.-][A-Z0-9]{1,3})?$' and length(name) between 1 and 256
    group by symbol
    on conflict (target, symbol) do update set ambiguous = c.ambiguous or excluded.ambiguous
        or (c.name, c.exchange) is distinct from (excluded.name, excluded.exchange);
    -- End of catalog is the provider's raw page length, never the filtered count.
    update public.market_ranking_catalog_import set
        next_page = p_page + 1,
        completed_at = case when p_raw_count < p_page_size then public.market_ranking_clock() end,
        failed_at = case when p_raw_count = p_page_size and p_page = 63 then public.market_ranking_clock() end,
        failure = case when p_raw_count = p_page_size and p_page = 63 then 'catalog_overflow' end,
        eligible = (select count(*) from public.market_ranking_catalog_row
            where target = p_target and not ambiguous)
    where target = p_target returning * into progress;
    if progress.completed_at is not null and progress.eligible = 0 then
        update public.market_ranking_catalog_import set completed_at = null,
            failed_at = public.market_ranking_clock(), failure = 'catalog_empty'
        where target = p_target returning * into progress;
    end if;
    return to_jsonb(progress);
end $$;

create or replace function public.market_ranking_catalog_fail(p_target date, p_reason text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    progress public.market_ranking_catalog_import;
begin
    insert into public.market_ranking_catalog_import(target) values (p_target) on conflict do nothing;
    update public.market_ranking_catalog_import set failed_at = public.market_ranking_clock(),
        failure = left(coalesce(p_reason, 'catalog_failed'), 64)
    where target = p_target and completed_at is null and failed_at is null;
    select * into progress from public.market_ranking_catalog_import where target = p_target;
    return to_jsonb(progress);
end $$;

create or replace function public.market_ranking_catalog_rows(p_target date)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select coalesce(jsonb_agg(jsonb_build_object('symbol', c.symbol, 'name', c.name, 'exchange', c.exchange)
        order by c.symbol collate "C"), '[]'::jsonb)
    from public.market_ranking_catalog_row c
    join public.market_ranking_catalog_import i on i.target = c.target
    where c.target = p_target and not c.ambiguous and i.completed_at is not null and i.failed_at is null
$$;

-- Freezes the cohort for one target session. A fresh cohort must come from
-- that session's complete, valid import; a reused one must be a prefix of the
-- latest cohort. Concurrent callers: the first insert wins, the rest see 'exists'.
create or replace function public.market_ranking_freeze(p_target date, p_window_start timestamptz,
    p_deadline timestamptz, p_cap integer, p_source text, p_members jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    settings public.market_ranking_settings;
    stamp timestamptz := public.market_ranking_clock();
    progress public.market_ranking_catalog_import;
    latest public.market_ranking_cohort;
    size integer;
    cohort bigint;
begin
    select * into settings from public.market_ranking_settings where id;
    if not settings.scan_enabled or p_cap is distinct from settings.cohort_cap or p_window_start > stamp
        or p_deadline <= stamp or jsonb_typeof(p_members) is distinct from 'array' then
        return jsonb_build_object('status', 'denied');
    end if;
    if exists (select 1 from public.market_ranking_run where target = p_target) then
        return jsonb_build_object('status', 'exists');
    end if;
    size := jsonb_array_length(p_members);
    if size < 1 or size > p_cap or size <> (select count(distinct value->>'symbol') from jsonb_array_elements(p_members)) then
        return jsonb_build_object('status', 'denied');
    end if;
    if p_source = 'fresh' then
        select * into progress from public.market_ranking_catalog_import where target = p_target;
        if progress.completed_at is null or progress.failed_at is not null or progress.eligible < 1
            or size <> least(p_cap, progress.eligible)
            or size <> (select count(*) from jsonb_to_recordset(p_members) m(symbol text, name text)
                join public.market_ranking_catalog_row c on c.target = p_target and c.symbol = m.symbol
                    and c.name = m.name and not c.ambiguous) then
            return jsonb_build_object('status', 'denied');
        end if;
        insert into public.market_ranking_cohort(source_target, members) values (p_target, p_members) returning id into cohort;
    elsif p_source = 'reused' then
        select * into latest from public.market_ranking_cohort order by id desc limit 1;
        if latest.id is null or size <> least(p_cap, jsonb_array_length(latest.members)) or p_members <>
            (select jsonb_agg(value order by ordinality) from jsonb_array_elements(latest.members) with ordinality
                where ordinality <= size) then
            return jsonb_build_object('status', 'denied');
        end if;
        cohort := latest.id;
    else
        return jsonb_build_object('status', 'denied');
    end if;
    insert into public.market_ranking_run(target, cohort_id, cohort_source, cap, members, window_start, deadline)
        values (p_target, cohort, p_source, p_cap, size, p_window_start, p_deadline) on conflict do nothing;
    if not found then
        return jsonb_build_object('status', 'exists');
    end if;
    insert into public.market_ranking_item(target, symbol, name, position)
    select p_target, value->>'symbol', value->>'name', ordinality from jsonb_array_elements(p_members) with ordinality;
    return jsonb_build_object('status', 'frozen', 'members', size, 'source', p_source);
end $$;

-- Bounded lease on the next pending symbols, in cohort order, skipping rows
-- another caller holds. Expired leases and elapsed back-offs become claimable.
create or replace function public.market_ranking_claim(p_target date, p_lease uuid, p_limit integer, p_seconds integer)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    stamp timestamptz := public.market_ranking_clock();
    claimed jsonb;
begin
    if p_lease is null or p_limit is null or p_limit not between 1 and 50 or p_seconds is null
        or p_seconds not between 5 and 120
        or not exists (select 1 from public.market_ranking_settings where id and scan_enabled)
        or not exists (select 1 from public.market_ranking_run where target = p_target
            and status = 'collecting' and deadline > stamp) then
        return '[]'::jsonb;
    end if;
    with picked as (
        select symbol from public.market_ranking_item
        where target = p_target and status = 'pending' and coalesce(lease_until, '-infinity') <= stamp
        order by position limit p_limit for update skip locked
    ), leased as (
        update public.market_ranking_item i set lease = p_lease, lease_until = stamp + make_interval(secs => p_seconds)
        from picked where i.target = p_target and i.symbol = picked.symbol
        returning i.symbol, i.name, i.position, i.transport_failures
    )
    select coalesce(jsonb_agg(jsonb_build_object('symbol', symbol, 'name', name, 'position', position,
        'transportFailures', transport_failures) order by position), '[]'::jsonb) into claimed from leased;
    return claimed;
end $$;

-- Outcomes: done (finite positive closes and volume), excluded (authoritative
-- provider answer without a usable exact-session pair), transport (retry after
-- a bounded back-off, never excluded), release (give the lease back unused).
create or replace function public.market_ranking_record(p_target date, p_symbol text, p_lease uuid,
    p_outcome text, p_evidence jsonb, p_reason text, p_backoff integer)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare
    stamp timestamptz := public.market_ranking_clock();
begin
    if not exists (select 1 from public.market_ranking_run where target = p_target
        and status = 'collecting' and deadline > stamp) then return false; end if;
    if p_outcome = 'done' and not (jsonb_typeof(p_evidence->'priorClose') = 'number'
        and jsonb_typeof(p_evidence->'close') = 'number' and jsonb_typeof(p_evidence->'volume') = 'number'
        and (p_evidence->>'priorClose')::numeric > 0 and (p_evidence->>'close')::numeric > 0
        and (p_evidence->>'volume')::numeric > 0) then return false; end if;
    if p_outcome not in ('done', 'excluded', 'transport', 'release') then return false; end if;
    update public.market_ranking_item set
        status = case p_outcome when 'done' then 'done' when 'excluded' then 'excluded' else 'pending' end,
        evidence = case when p_outcome = 'done' then p_evidence else evidence end,
        reason = case when p_outcome in ('excluded', 'transport') then left(coalesce(p_reason, p_outcome), 64) else reason end,
        transport_failures = transport_failures + case when p_outcome = 'transport' then 1 else 0 end,
        lease = null,
        lease_until = case when p_outcome = 'transport'
            then stamp + make_interval(secs => least(900, greatest(5, coalesce(p_backoff, 60)))) end,
        updated_at = stamp
    where target = p_target and symbol = p_symbol and status = 'pending' and lease = p_lease and lease_until > stamp;
    return found;
end $$;

create or replace function public.market_ranking_evidence(p_target date)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select coalesce(jsonb_agg(jsonb_build_object('symbol', symbol, 'name', name, 'evidence', evidence)
        order by symbol collate "C"), '[]'::jsonb)
    from public.market_ranking_item where target = p_target and status = 'done'
$$;

-- Atomic publication: only a collecting run, before its deadline, with no
-- pending symbol, whose payload names exactly the measured symbols. Streak and
-- approved pointer move in the same transaction.
create or replace function public.market_ranking_publish(p_target date, p_prior date, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    settings public.market_ranking_settings;
    run public.market_ranking_run;
    stamp timestamptz;
    measured integer;
    streak integer;
    promote boolean;
begin
    select * into settings from public.market_ranking_settings where id for update;
    select * into run from public.market_ranking_run where target = p_target for update;
    stamp := public.market_ranking_clock();
    if run.target is null then return jsonb_build_object('status', 'missing'); end if;
    if run.status <> 'collecting' then return jsonb_build_object('status', run.status); end if;
    if run.deadline <= stamp then return jsonb_build_object('status', 'late'); end if;
    if not settings.scan_enabled then return jsonb_build_object('status', 'disabled'); end if;
    if p_prior is null or p_prior >= p_target then return jsonb_build_object('status', 'denied'); end if;
    if exists (select 1 from public.market_ranking_item where target = p_target and status = 'pending') then
        return jsonb_build_object('status', 'incomplete');
    end if;
    select count(*) into measured from public.market_ranking_item where target = p_target and status = 'done';
    if measured = 0 then return jsonb_build_object('status', 'empty'); end if;
    if jsonb_typeof(p_payload) is distinct from 'object' or p_payload->>'sessionDate' is distinct from p_target::text
        or p_payload->>'session' is distinct from 'closed'
        or jsonb_typeof(p_payload->'scope'->'symbols') is distinct from 'array'
        or (select array_agg(x order by x collate "C") from jsonb_array_elements_text(p_payload->'scope'->'symbols') x)
            is distinct from (select array_agg(symbol order by symbol collate "C") from public.market_ranking_item
                where target = p_target and status = 'done') then
        return jsonb_build_object('status', 'denied');
    end if;
    if run.cap <> settings.cohort_cap then streak := 0;
    elsif settings.streak_count > 0 and settings.streak_session = p_prior and settings.streak_cap = run.cap then
        streak := settings.streak_count + 1;
    else streak := 1;
    end if;
    promote := streak > 0 and (coalesce(settings.approved_cap = run.cap, false) or streak >= 3);
    insert into public.market_ranking_snapshot(target, payload, cap, members, measured, streak, published_at)
        values (p_target, p_payload, run.cap, run.members, measured, streak, stamp);
    update public.market_ranking_run set status = 'published', finished_at = stamp where target = p_target;
    update public.market_ranking_settings set
        streak_count = streak,
        streak_session = case when streak > 0 then p_target end,
        streak_cap = case when streak > 0 then run.cap end,
        approved_target = case when promote then p_target else approved_target end,
        approved_cap = case when promote then run.cap else approved_cap end
    where id;
    return jsonb_build_object('status', 'published', 'streak', streak, 'approved', promote);
end $$;

-- Read-only view for the public route: gates plus the approved snapshot.
create or replace function public.market_ranking_served()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select jsonb_build_object(
        'serveEnabled', s.serve_enabled,
        'approvedTarget', s.approved_target,
        'payload', (select p.payload from public.market_ranking_snapshot p where p.target = s.approved_target))
    from public.market_ranking_settings s where s.id
$$;

-- Readiness evidence for operators: gates, streak, pointer, recent runs.
create or replace function public.market_ranking_readiness()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
    select jsonb_build_object(
        'settings', (select to_jsonb(s) - 'id' from public.market_ranking_settings s where s.id),
        'runs', (select coalesce(jsonb_agg(entry order by entry->>'target' desc), '[]'::jsonb) from (
            select to_jsonb(r) || jsonb_build_object(
                'done', (select count(*) from public.market_ranking_item i where i.target = r.target and i.status = 'done'),
                'excluded', (select count(*) from public.market_ranking_item i where i.target = r.target and i.status = 'excluded'),
                'pending', (select count(*) from public.market_ranking_item i where i.target = r.target and i.status = 'pending'),
                'transportFailures', (select coalesce(sum(i.transport_failures), 0) from public.market_ranking_item i where i.target = r.target),
                'snapshotStreak', (select p.streak from public.market_ranking_snapshot p where p.target = r.target)) as entry
            from public.market_ranking_run r order by r.target desc limit 10) recent),
        'catalog', (select to_jsonb(c) from public.market_ranking_catalog_import c order by c.target desc limit 1))
$$;

-- Bounded storage, run by the daily bootstrap: catalog evidence for 14 days,
-- finished per-symbol items for 30, cohorts no run references after 30.
-- Active runs, run and snapshot rows (the approved one included) are kept.
create or replace function public.market_ranking_prune()
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    today date := public.market_ranking_clock()::date;
    imports integer;
    items integer;
    cohorts integer;
begin
    delete from public.market_ranking_catalog_import where target < today - 14;
    get diagnostics imports = row_count;
    delete from public.market_ranking_item i using public.market_ranking_run r
        where i.target = r.target and r.status <> 'collecting' and r.target < today - 30;
    get diagnostics items = row_count;
    delete from public.market_ranking_cohort k where k.created_at < public.market_ranking_clock() - interval '30 days'
        and k.id <> (select max(id) from public.market_ranking_cohort)
        and not exists (select 1 from public.market_ranking_run r where r.cohort_id = k.id);
    get diagnostics cohorts = row_count;
    return jsonb_build_object('imports', imports, 'items', items, 'cohorts', cohorts);
end $$;

-- Scheduler bootstrap, called by the authenticated daily Vercel cron with a
-- bearer derived from CRON_SECRET for this tick alone (the raw secret never
-- reaches the database). Scan gate off: the job is removed. On: the derived
-- bearer is stored in Vault and the bounded minute tick is (re)registered.
-- The job reads the bearer from Vault when it runs, so cron.job holds no secret.
create or replace function public.market_ranking_scheduler(p_bearer text)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare
    enabled boolean;
    secret_id uuid;
    current_secret text;
begin
    if p_bearer is null or p_bearer !~ '^[0-9a-f]{64}$' then return 'denied'; end if;
    perform public.market_ranking_prune();
    if to_regprocedure('cron.schedule(text,text,text)') is null then return 'pg_cron_missing'; end if;
    select scan_enabled into enabled from public.market_ranking_settings where id;
    if not coalesce(enabled, false) then
        if exists (select 1 from cron.job where jobname = 'finnacalc-market-rankings-tick') then
            perform cron.unschedule('finnacalc-market-rankings-tick');
            return 'unscheduled';
        end if;
        return 'disabled';
    end if;
    if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then return 'pg_net_missing'; end if;
    if to_regclass('vault.decrypted_secrets') is null then return 'vault_missing'; end if;
    select id, decrypted_secret into secret_id, current_secret
        from vault.decrypted_secrets where name = 'finnacalc_market_rankings_tick';
    if secret_id is null then
        perform vault.create_secret(p_bearer, 'finnacalc_market_rankings_tick',
            'Derived bearer for the overnight market-rankings tick only');
    elsif current_secret is distinct from p_bearer then
        perform vault.update_secret(secret_id, p_bearer);
    end if;
    -- 04:00-14:59 UTC on weekdays covers 00:15-09:15 New York in both EST and EDT;
    -- the route itself checks the exchange calendar and the gates.
    perform cron.schedule('finnacalc-market-rankings-tick', '* 4-14 * * 1-5', $job$
        select net.http_post(
            url := 'https://app.finnacalc.com/api/cron/market-rankings',
            body := '{}'::jsonb,
            params := '{}'::jsonb,
            headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization',
                'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                    where name = 'finnacalc_market_rankings_tick')),
            timeout_milliseconds := 60000)
    $job$);
    return 'scheduled';
end $$;

revoke execute on function public.market_ranking_clock(), public.market_ranking_state(date),
    public.market_ranking_expire(), public.market_ranking_catalog_page(date,integer,jsonb,integer,integer),
    public.market_ranking_catalog_fail(date,text), public.market_ranking_catalog_rows(date),
    public.market_ranking_freeze(date,timestamptz,timestamptz,integer,text,jsonb),
    public.market_ranking_claim(date,uuid,integer,integer),
    public.market_ranking_record(date,text,uuid,text,jsonb,text,integer),
    public.market_ranking_evidence(date), public.market_ranking_publish(date,date,jsonb),
    public.market_ranking_served(), public.market_ranking_readiness(), public.market_ranking_scheduler(text),
    public.market_ranking_prune()
    from public, anon, authenticated;
grant execute on function public.market_ranking_state(date),
    public.market_ranking_expire(), public.market_ranking_catalog_page(date,integer,jsonb,integer,integer),
    public.market_ranking_catalog_fail(date,text), public.market_ranking_catalog_rows(date),
    public.market_ranking_freeze(date,timestamptz,timestamptz,integer,text,jsonb),
    public.market_ranking_claim(date,uuid,integer,integer),
    public.market_ranking_record(date,text,uuid,text,jsonb,text,integer),
    public.market_ranking_evidence(date), public.market_ranking_publish(date,date,jsonb),
    public.market_ranking_served(), public.market_ranking_readiness(), public.market_ranking_scheduler(text)
    to service_role;
