# Overnight daily market rankings (Finazon)

`GET /api/market-rankings?scope=finazon-daily` serves a ranking of the latest
completed U.S. session across a cohort of up to 750 common stocks, built
overnight from the existing Finazon feed. Until the database gates and the
promotion rule allow it — and whenever no snapshot has been approved — the
daily scope answers **exactly** as `scope=finazon-basic` (the fixed six,
`X-Finna-Volume-Scope: regular-session-feed`). `scope=finazon-basic` itself is
unchanged.

Nothing here runs until an operator turns it on. Every gate ships off.

## What it does

- **Window.** 00:15–09:15 New York time on a day an exchange session opens
  (NYSE calendar in `equity-sessions.ts`, 2026–2028; weekends and holidays
  have no window). The target is the latest completed session, the prior is
  the session before it; short days close at 13:00 and `asOf` says so.
- **Cohort.** Eligible = Finazon `tickers` rows in USD, `COMMON_STOCK`, listed
  on a U.S. venue (XNYS, XNAS/XNGS/XNMS/XNCM, XASE, ARCX, BATS), not listed
  twice with conflicting details. Curated research stocks first, then the
  rest interleaved across venues in proportion to venue size, each venue in a
  fixed hash order. Every prefix is the same selection at a smaller cap, so a
  500 cohort is the first 500 of the 750.
- **Catalog.** Each target session pages the catalog through the existing
  `tickers` quota (16/min, idempotent per page, up to 8 pages a tick). End of
  catalog is the provider's **raw** page length below 1000; page 63 still full
  is an overflow. A complete import with at least one eligible row freezes a
  fresh cohort; a smaller universe ranks all of it. Otherwise, after 01:15 ET
  (or immediately on an unsupported request), the previous cohort is reused as
  a prefix. With no previous cohort the tick keeps paging. Transient catalog
  errors leave the page pending for the next tick. Pages also refresh the
  shared `market_equity_reference` index.
- **Bars.** Per symbol, exactly one request: `1d`, `order=asc`,
  `prepost=false`, `adjust=splits`, `start_at` = prior 00:00Z, `end_at` =
  target 23:59:59Z, `page_size` = calendar days from prior to target (Finazon
  also returns Saturday rows). Bars map to sessions by UTC date; only the two
  exact session ids count. Before fetching, the canonical split-adjusted daily
  chart entry is read from the cache (no quota) and used only if it was
  fetched after the window opened and holds both exact sessions. Responses
  fetched before the window opened are never used.
- **Exclusion vs. retry.** Excluded only on an authoritative answer: a
  well-formed response without the exact prior or target session, or a
  measured zero-volume target. Transport errors, malformed or duplicated
  session rows, and a day-over-day ratio beyond 10× stay pending with back-off
  and block publication.
- **Quota.** `time_series` calls go through `market_acquire` as `supporting`
  demand: at most `FINAZON_RPM_TIME_SERIES − 2` per minute (2/min at the
  default 4), the same single counter Stock Detail uses, with the shared
  `finazon-total` limit, waiter queue, `retryAt` and provider cooldowns. A
  credit freeing within 5 s is waited for once; otherwise the tick releases its
  leases and the next minute resumes the same symbols in cohort order. 750
  cold symbols need about 6¼ hours at 2/min.
- **Durability.** Per-symbol progress lives in `market_ranking_item` with a
  90 s lease (`for update skip locked`); overlapping ticks never fetch the
  same symbol twice. Publication is one transaction that refuses a run past
  its deadline, any pending symbol, or a payload whose `scope.symbols` differs
  from the measured set.
- **Promotion.** A publish on time with the configured cap extends the streak
  only when the previous streak session is the exact prior session. The third
  consecutive run sets `approved_target`/`approved_cap`; afterwards every
  on-time run at that cap advances the pointer. A miss (deadline passed
  unpublished) sets the streak to 0 but never clears the pointer. Before the
  first promotion a missed run above 500 also sets `cohort_cap = 500`, so the
  next nights continue unattended. Changing `cohort_cap` resets the streak
  (trigger) and the pointer only moves after three new consecutive runs.
- **Serving.** `serve_enabled` and an approved snapshot: the route returns it
  read-only (one `market_ranking_served` call), with its own `sessionDate`
  and `asOf` (the actual close). Response: the finazon-basic schema —
  `session: "closed"`, `delayMinutes: 0`, `mostActive`, `movers`, `gainers`
  (strictly positive), `losers` (strictly negative), every row with `price`
  (target close), `scope: { provider: "finazon-basic", symbols: <measured>,
  volumeBasis: "consolidated-daily" }`, header
  `X-Finna-Volume-Scope: consolidated-daily`.

## Production steps (operator)

All SQL runs in the Supabase SQL editor as `postgres`. None of it touches
user data.

1. **Migrate (additive).** Apply `apps/app/supabase/market_rankings_daily.sql`
   after `market_acquisition.sql`. It only creates tables and functions,
   re-applies safely, and inserts the settings row with every gate off.
   Verify:
   ```sql
   select scan_enabled, serve_enabled, cohort_cap, approved_target from market_ranking_settings;
   -- false, false, 750, null
   ```
2. **Extensions.** `pg_cron` and Vault are installed. Enable `pg_net`
   (Database → Extensions, or `create extension if not exists pg_net;`).
3. **Deploy the app** with this change. `apps/app/vercel.json` adds the daily
   bootstrap cron `0 2 * * *` → `/api/cron/market-rankings-bootstrap`
   (before 00:15 ET in both EST and EDT even if Vercel runs it late). It uses
   the existing `CRON_SECRET`; no new environment variable, credential or plan.
4. **Enable scanning** (serving stays off):
   ```sql
   update market_ranking_settings set scan_enabled = true;
   ```
   The next bootstrap stores `HMAC-SHA256(CRON_SECRET, "finnacalc:market-rankings-tick:v1")`
   in Vault as `finnacalc_market_rankings_tick` and registers
   `finnacalc-market-rankings-tick` (`* 4-14 * * 1-5`, UTC), which POSTs to
   `https://app.finnacalc.com/api/cron/market-rankings` with that bearer read
   from Vault at run time. The raw `CRON_SECRET` never reaches the database
   and `cron.job` holds no secret. The tick route accepts only the derived
   bearer. To register without waiting, trigger the Vercel cron once from the
   Vercel dashboard (Settings → Cron Jobs → Run). The bootstrap reports
   `scheduled`, `disabled`, `unscheduled`, `pg_net_missing`, `vault_missing`
   or `pg_cron_missing`, and prunes old scan rows (catalog evidence after 14
   days, finished per-symbol rows after 30; runs, snapshots and the approved
   snapshot are kept).
5. **Watch readiness** each morning after 09:15 ET:
   ```sql
   select market_ranking_readiness();
   select jobname, schedule, active from cron.job where jobname = 'finnacalc-market-rankings-tick';
   select status_code, created from net._http_response order by created desc limit 5;
   ```
   Evidence of a qualifying run: `status = 'published'`, `finished_at` before
   `deadline`, `pending = 0`, `cap` = configured cap, `snapshotStreak`
   increasing 1, 2, 3 on consecutive exchange sessions. `settings.approved_target`
   becomes non-null only on the third.
6. **After a miss before promotion** the cap is already 500 and the streak is
   0; nothing to do but keep watching. After promotion a miss leaves the
   approved snapshot served; if misses repeat at 750, lower the cap
   deliberately (`update market_ranking_settings set cohort_cap = 500;`); the
   old snapshot keeps serving until 500 requalifies.
7. **Serve** once `approved_target` is set:
   ```sql
   update market_ranking_settings set serve_enabled = true;
   ```
   Check `GET https://app.finnacalc.com/api/market-rankings?scope=finazon-daily`
   returns `X-Finna-Volume-Scope: consolidated-daily` and the approved
   `sessionDate`.

### Rollback

- Stop serving immediately (the daily scope answers as finazon-basic again):
  `update market_ranking_settings set serve_enabled = false;`
- Stop scanning: `update market_ranking_settings set scan_enabled = false;`
  Ticks return `disabled` at once; the next bootstrap unschedules the job. To
  unschedule now: `select cron.unschedule('finnacalc-market-rankings-tick');`
- The tables are self-contained. Leaving them in place is harmless; nothing
  else reads them.

## Local verification

```sh
cd apps/app
npm test                                   # unit + route tests (PGlite tick tests skip)
npx tsc --noEmit
# Real SQL on a disposable PGlite (@electric-sql/pglite installed anywhere):
node supabase/tests/market-rankings-daily.mjs /path/to/@electric-sql/pglite/dist/index.js
node supabase/tests/market-acquisition.mjs   /path/to/@electric-sql/pglite/dist/index.js
FINNACALC_PGLITE=/path/to/@electric-sql/pglite/dist/index.js npx vitest run lib/__tests__/overnight-rankings.test.ts
```

The SQL harness replaces `pg_cron`, `pg_net` and Vault with recorders and the
clock with a setting; it touches no live database. Provider responses are
fixtures; no Finazon request is made.
