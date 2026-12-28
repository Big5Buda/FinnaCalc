begin;

create table public.alpaca_screener_completed (
    kind text primary key check (kind in ('daily', 'weekly')),
    session_date date not null,
    as_of timestamptz not null,
    payload jsonb not null check (jsonb_typeof(payload) = 'array')
);

alter table public.alpaca_screener_completed enable row level security;
revoke all on public.alpaca_screener_completed from public, anon, authenticated;
grant select, insert, update on public.alpaca_screener_completed to service_role;

create function public.alpaca_screener_publish_completed(snapshots jsonb)
returns void language sql set search_path = '' as $$
    insert into public.alpaca_screener_completed as stored (kind, session_date, as_of, payload)
    select kind, session_date, as_of, payload
    from jsonb_to_recordset(snapshots) as incoming(kind text, session_date date, as_of timestamptz, payload jsonb)
    on conflict (kind) do update
    set session_date = excluded.session_date, as_of = excluded.as_of, payload = excluded.payload
    where stored.session_date < excluded.session_date;
$$;

revoke all on function public.alpaca_screener_publish_completed(jsonb) from public, anon, authenticated;
grant execute on function public.alpaca_screener_publish_completed(jsonb) to service_role;

commit;
