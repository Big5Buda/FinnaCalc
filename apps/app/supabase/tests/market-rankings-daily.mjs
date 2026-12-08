// Local SQL checks for market_rankings_daily.sql on a disposable PGlite.
// Usage: node supabase/tests/market-rankings-daily.mjs <path to @electric-sql/pglite dist/index.js>
// pg_cron, pg_net and Vault are replaced by recorders; no live database is touched.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const db = new PGlite()
const migration = await readFile(new URL("../market_rankings_daily.sql", import.meta.url), "utf8")

async function call(name, args = {}) {
    const keys = Object.keys(args)
    const sql = `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")}) as result`
    const values = keys.map(key => args[key] !== null && typeof args[key] === "object" ? JSON.stringify(args[key]) : args[key])
    return (await db.query(sql, values)).rows[0].result
}
const setNow = iso => db.query("select set_config('test.now', $1, false)", [iso])
const admin = async sql => { await db.exec("reset role;"); const result = await db.query(sql); await db.exec("set role service_role;"); return result }
const settings = async () => (await admin("select * from market_ranking_settings")).rows[0]
const member = symbol => ({ symbol, name: symbol + " Inc" })
const row = (symbol, extra = {}) => ({ symbol, name: symbol + " Inc", exchange: "XNYS", assetType: "COMMON_STOCK", ...extra })
const evidence = { priorClose: 100, close: 101, volume: 5 }
const payload = (target, symbols) => ({ sessionDate: target, session: "closed", asOf: target + "T21:00:00.000Z",
    mostActive: [], movers: [], gainers: [], losers: [], scope: { provider: "finazon-basic", symbols, volumeBasis: "consolidated-daily" } })

/** Complete a run for `target` with the given members, every symbol measured. */
async function completeRun(target, prior, members, source, { now, deadline } = {}) {
    await setNow(now ?? target + "T10:00:00Z")
    const frozen = await call("market_ranking_freeze", { p_target: target, p_window_start: target + "T05:15:00Z",
        p_deadline: deadline ?? target + "T23:00:00Z", p_cap: (await settings()).cohort_cap, p_source: source, p_members: members })
    assert.equal(frozen.status, "frozen", JSON.stringify(frozen))
    const lease = randomUUID()
    const claimed = await call("market_ranking_claim", { p_target: target, p_lease: lease, p_limit: 50, p_seconds: 60 })
    for (const item of claimed) assert.equal(await call("market_ranking_record", { p_target: target, p_symbol: item.symbol,
        p_lease: lease, p_outcome: "done", p_evidence: evidence, p_reason: null, p_backoff: 0 }), true)
    return call("market_ranking_publish", { p_target: target, p_prior: prior, p_payload: payload(target, members.map(m => m.symbol).sort()) })
}

try {
    await db.exec("create role anon; create role authenticated; create role service_role;")
    await db.exec(await readFile(new URL("../market_acquisition.sql", import.meta.url), "utf8"))
    await db.exec(migration)
    await db.exec(migration) // re-applying is safe
    await db.exec(`create or replace function public.market_ranking_clock() returns timestamptz language sql volatile
        as $$ select current_setting('test.now')::timestamptz $$;`)
    await db.exec("grant usage on schema public to service_role;")
    await setNow("2026-12-08T06:00:00Z")

    await db.exec("set role anon;")
    await assert.rejects(call("market_ranking_served"))
    await assert.rejects(call("market_ranking_state", { p_target: null }))
    await db.exec("reset role; set role authenticated;")
    await assert.rejects(call("market_ranking_claim", { p_target: "2026-12-07", p_lease: randomUUID(), p_limit: 1, p_seconds: 30 }))
    await db.exec("reset role; set role service_role;")
    await assert.rejects(db.query("select * from market_ranking_settings"), "tables stay private even to the service role")

    // Defaults: every gate off, cap 750, nothing approved.
    const initial = await settings()
    assert.deepEqual([initial.scan_enabled, initial.serve_enabled, initial.cohort_cap, initial.approved_target], [false, false, 750, null])
    assert.deepEqual(await call("market_ranking_served"), { serveEnabled: false, approvedTarget: null, payload: null })

    // Catalog: idempotent pages, EOF by raw provider count even when a page has zero eligible rows.
    const target = "2026-12-07", prior = "2026-12-04"
    let page = await call("market_ranking_catalog_page", { p_target: target, p_page: 0,
        p_rows: [row("AAA"), row("BBB", { exchange: "XNAS" }), row("ETF1", { assetType: "ETF" }), row("OTC1", { exchange: "OTCM" })],
        p_raw_count: 1000, p_page_size: 1000 })
    assert.deepEqual([page.next_page, page.eligible, page.completed_at], [1, 2, null])
    page = await call("market_ranking_catalog_page", { p_target: target, p_page: 0, p_rows: [row("ZZZ")], p_raw_count: 1000, p_page_size: 1000 })
    assert.deepEqual([page.next_page, page.eligible], [1, 2], "a page stored by another tick changes nothing")
    page = await call("market_ranking_catalog_page", { p_target: target, p_page: 1, p_rows: [], p_raw_count: 1000, p_page_size: 1000 })
    assert.equal(page.completed_at, null, "a full raw page with zero eligible rows is not the end")
    page = await call("market_ranking_catalog_page", { p_target: target, p_page: 2,
        p_rows: [row("CCC"), row("AAA", { exchange: "XNAS" })], p_raw_count: 7, p_page_size: 1000 })
    assert.ok(page.completed_at)
    assert.equal(page.eligible, 2, "AAA listed twice with different venues is ambiguous and dropped")
    assert.deepEqual((await call("market_ranking_catalog_rows", { p_target: target })).map(r => r.symbol), ["BBB", "CCC"])
    const empty = await call("market_ranking_catalog_page", { p_target: "2026-12-01", p_page: 0, p_rows: [], p_raw_count: 0, p_page_size: 1000 })
    assert.deepEqual([empty.completed_at, empty.failure], [null, "catalog_empty"])
    assert.deepEqual(await call("market_ranking_catalog_rows", { p_target: "2026-12-01" }), [])
    for (let p = 0; p < 63; p++) await call("market_ranking_catalog_page", { p_target: "2026-12-02", p_page: p, p_rows: [], p_raw_count: 1000, p_page_size: 1000 })
    const overflow = await call("market_ranking_catalog_page", { p_target: "2026-12-02", p_page: 63, p_rows: [row("DDD")], p_raw_count: 1000, p_page_size: 1000 })
    assert.equal(overflow.failure, "catalog_overflow")

    // Freeze: denied while the scan gate is off.
    const members = [member("BBB"), member("CCC")]
    const freeze = (extra = {}) => call("market_ranking_freeze", { p_target: target, p_window_start: "2026-12-08T05:15:00Z",
        p_deadline: "2026-12-08T14:15:00Z", p_cap: 750, p_source: "fresh", p_members: members, ...extra })
    assert.equal((await freeze()).status, "denied")
    await admin("update market_ranking_settings set scan_enabled = true")
    assert.equal((await freeze({ p_members: [member("BBB"), member("ZZZ")] })).status, "denied", "fresh members must be catalog rows")
    assert.equal((await freeze({ p_members: [member("BBB")] })).status, "denied", "fresh cohort takes every eligible name up to the cap")
    assert.equal((await freeze({ p_source: "reused" })).status, "denied", "nothing to reuse yet")
    assert.equal((await freeze({ p_cap: 500 })).status, "denied", "cap must match the configured cap")
    const raced = await Promise.all([freeze(), freeze()])
    assert.deepEqual(raced.map(r => r.status).sort(), ["exists", "frozen"])

    // Claims: disjoint under overlap, lease-checked records, transport back-off, release.
    const [first, second] = await Promise.all([randomUUID(), randomUUID()].map(lease =>
        call("market_ranking_claim", { p_target: target, p_lease: lease, p_limit: 1, p_seconds: 60 }).then(items => ({ lease, items }))))
    assert.deepEqual([...first.items, ...second.items].map(i => i.symbol).sort(), ["BBB", "CCC"])
    const record = (lease, symbol, outcome, extra = {}) => call("market_ranking_record", { p_target: target, p_symbol: symbol,
        p_lease: lease, p_outcome: outcome, p_evidence: null, p_reason: null, p_backoff: 60, ...extra })
    const b = first.items[0].symbol === "BBB" ? first : second, c = b === first ? second : first
    assert.equal(await record(c.lease, "BBB", "release"), false, "another caller's lease cannot record")
    assert.equal(await record(b.lease, "BBB", "done", { p_evidence: { priorClose: 100, close: 0, volume: 1 } }), false, "zero close rejected")
    assert.equal(await record(b.lease, "BBB", "transport", { p_reason: "transport_upstream" }), true)
    assert.deepEqual(await call("market_ranking_claim", { p_target: target, p_lease: randomUUID(), p_limit: 5, p_seconds: 60 }), [],
        "back-off and live lease both hold")
    assert.equal((await call("market_ranking_publish", { p_target: target, p_prior: prior, p_payload: payload(target, ["BBB", "CCC"]) })).status,
        "incomplete", "an unresolved transport failure blocks publication")
    assert.equal(await record(c.lease, "CCC", "excluded", { p_reason: "target_missing" }), true)
    await setNow("2026-12-08T06:01:01Z")
    const retry = randomUUID()
    const again = await call("market_ranking_claim", { p_target: target, p_lease: retry, p_limit: 5, p_seconds: 60 })
    assert.deepEqual(again.map(i => [i.symbol, i.transportFailures]), [["BBB", 1]], "resumes after the back-off")
    assert.equal(await record(retry, "BBB", "done", { p_evidence: evidence }), true)
    assert.equal((await call("market_ranking_publish", { p_target: target, p_prior: prior, p_payload: payload(target, ["BBB", "CCC"]) })).status,
        "denied", "payload must name exactly the measured symbols")
    const published = await call("market_ranking_publish", { p_target: target, p_prior: prior, p_payload: payload(target, ["BBB"]) })
    assert.deepEqual(published, { status: "published", streak: 1, approved: false })
    assert.equal((await call("market_ranking_publish", { p_target: target, p_prior: prior, p_payload: payload(target, ["BBB"]) })).status,
        "published", "a second publisher changes nothing")
    assert.deepEqual(await call("market_ranking_claim", { p_target: target, p_lease: randomUUID(), p_limit: 5, p_seconds: 60 }), [])

    // Streak: second on-time consecutive run is still not approved.
    const two = await completeRun("2026-12-08", "2026-12-07", members, "reused")
    assert.deepEqual(two, { status: "published", streak: 2, approved: false })
    assert.equal((await call("market_ranking_served")).approvedTarget, null)

    // A miss before any promotion: streak resets and the cap drops to 500.
    await setNow("2026-12-10T06:00:00Z")
    assert.equal((await call("market_ranking_freeze", { p_target: "2026-12-09", p_window_start: "2026-12-10T05:15:00Z",
        p_deadline: "2026-12-10T14:15:00Z", p_cap: 750, p_source: "reused", p_members: members })).status, "frozen")
    await setNow("2026-12-10T14:15:00Z")
    assert.equal((await call("market_ranking_publish", { p_target: "2026-12-09", p_prior: "2026-12-08", p_payload: payload("2026-12-09", []) })).status, "late")
    assert.equal(await call("market_ranking_claim", { p_target: "2026-12-09", p_lease: randomUUID(), p_limit: 5, p_seconds: 60 }).then(r => r.length), 0)
    assert.equal(await call("market_ranking_expire"), 1)
    let s = await settings()
    assert.deepEqual([s.streak_count, s.cohort_cap, s.approved_target], [0, 500, null])

    // Three consecutive on-time runs at 500 promote the third snapshot.
    assert.deepEqual(await completeRun("2026-12-10", "2026-12-09", members, "reused"), { status: "published", streak: 1, approved: false })
    assert.deepEqual(await completeRun("2026-12-11", "2026-12-10", members, "reused"), { status: "published", streak: 2, approved: false })
    assert.deepEqual(await completeRun("2026-12-14", "2026-12-11", members, "reused"), { status: "published", streak: 3, approved: true })
    s = await settings()
    assert.deepEqual([s.approved_target.toISOString().slice(0, 10), s.approved_cap], ["2026-12-14", 500])
    assert.equal((await call("market_ranking_served")).approvedTarget, "2026-12-14")
    assert.equal((await call("market_ranking_served")).serveEnabled, false, "serving still needs its own gate")
    await admin("update market_ranking_settings set serve_enabled = true")
    const served = await call("market_ranking_served")
    assert.deepEqual([served.serveEnabled, served.payload.sessionDate], [true, "2026-12-14"])

    // After promotion a miss keeps the approved snapshot and the cap.
    await setNow("2026-12-16T06:00:00Z")
    await call("market_ranking_freeze", { p_target: "2026-12-15", p_window_start: "2026-12-16T05:15:00Z",
        p_deadline: "2026-12-16T14:15:00Z", p_cap: 500, p_source: "reused", p_members: members })
    await setNow("2026-12-16T15:00:00Z")
    assert.equal(await call("market_ranking_expire"), 1)
    s = await settings()
    assert.deepEqual([s.streak_count, s.cohort_cap, s.approved_target.toISOString().slice(0, 10)], [0, 500, "2026-12-14"])
    assert.equal((await call("market_ranking_served")).payload.sessionDate, "2026-12-14", "prior approved snapshot keeps its own date")

    // Same cap, on time, after promotion: the pointer advances even with streak 1.
    assert.deepEqual(await completeRun("2026-12-16", "2026-12-15", members, "reused"), { status: "published", streak: 1, approved: true })
    // A changed cap requalifies: the old snapshot stays approved until three new runs.
    await admin("update market_ranking_settings set cohort_cap = 750")
    assert.deepEqual(await completeRun("2026-12-17", "2026-12-16", members, "reused"), { status: "published", streak: 1, approved: false })
    assert.deepEqual(await completeRun("2026-12-18", "2026-12-17", members, "reused"), { status: "published", streak: 2, approved: false })
    assert.equal((await call("market_ranking_served")).approvedTarget, "2026-12-16")
    assert.deepEqual(await completeRun("2026-12-21", "2026-12-18", members, "reused"), { status: "published", streak: 3, approved: true })
    s = await settings()
    assert.deepEqual([s.approved_cap, s.cohort_cap], [750, 750])
    // A gap (no run for 2026-12-22) restarts the streak at 1 without a recorded miss.
    assert.deepEqual(await completeRun("2026-12-23", "2026-12-22", members, "reused"), { status: "published", streak: 1, approved: true })

    // Scheduler: recorders stand in for pg_cron, pg_net and Vault.
    await db.exec(`reset role;
        create schema cron; create table cron.job(jobname text primary key, schedule text, command text);
        create function cron.schedule(n text, s text, c text) returns bigint language sql as
            $$ insert into cron.job values (n, s, c) on conflict (jobname) do update set schedule = s, command = c returning 1::bigint $$;
        create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n returning true $$;
        set role service_role;`)
    const bearer = "a".repeat(64)
    await admin("update market_ranking_settings set scan_enabled = false")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: "not-hex" }), "denied")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "disabled")
    await admin("update market_ranking_settings set scan_enabled = true")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "pg_net_missing")
    await db.exec(`reset role;
        create schema net; create function net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer)
            returns bigint language sql as $$ select 1::bigint $$;
        set role service_role;`)
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "vault_missing")
    await db.exec(`reset role;
        create schema vault; create table vault.secrets(id uuid primary key default gen_random_uuid(), name text unique, secret text, description text);
        create view vault.decrypted_secrets as select id, name, secret as decrypted_secret from vault.secrets;
        create function vault.create_secret(s text, n text, d text) returns uuid language sql as
            $$ insert into vault.secrets(name, secret, description) values (n, s, d) returning id $$;
        create function vault.update_secret(i uuid, s text) returns void language sql as $$ update vault.secrets set secret = s where id = i $$;
        set role service_role;`)
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "scheduled")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: "b".repeat(64) }), "scheduled")
    const job = (await admin("select * from cron.job")).rows
    assert.equal(job.length, 1)
    assert.equal(job[0].schedule, "* 4-14 * * 1-5")
    assert.ok(job[0].command.includes("https://app.finnacalc.com/api/cron/market-rankings"))
    assert.ok(!job[0].command.includes("b".repeat(64)) && !job[0].command.includes(bearer), "no secret text in cron.job")
    const vault = (await admin("select name, secret from vault.secrets")).rows
    assert.deepEqual(vault, [{ name: "finnacalc_market_rankings_tick", secret: "b".repeat(64) }])
    await admin("update market_ranking_settings set scan_enabled = false")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "unscheduled")
    assert.equal((await admin("select count(*)::int as n from cron.job")).rows[0].n, 0)

    // Retention: old catalog evidence and finished items go, approved snapshot stays.
    await setNow("2027-02-01T00:00:00Z")
    await assert.rejects(call("market_ranking_prune"), "prune runs only inside the scheduler bootstrap")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "disabled")
    const left = (await admin(`select (select count(*) from market_ranking_catalog_import)::int as imports,
        (select count(*) from market_ranking_item)::int as items, (select count(*) from market_ranking_snapshot)::int as snapshots`)).rows[0]
    assert.deepEqual(left, { imports: 0, items: 0, snapshots: 10 })
    assert.equal((await call("market_ranking_served")).payload.sessionDate, "2026-12-23")
    await admin("insert into market_ranking_cohort(source_target, members, created_at) values ('2026-11-01', '[]', '2026-11-01'), ('2026-11-02', '[]', '2026-11-02')")
    assert.equal(await call("market_ranking_scheduler", { p_bearer: bearer }), "disabled")
    assert.deepEqual((await admin(`select (select count(*) from market_ranking_cohort)::int as cohorts,
        (select count(*) from market_ranking_run where cohort_id is null)::int as orphaned,
        (select count(*) from market_ranking_cohort k where exists (select 1 from market_ranking_run r where r.cohort_id = k.id))::int as referenced`)).rows[0],
        { cohorts: 2, orphaned: 0, referenced: 1 }, "runs aged past 30 days keep their cohort; the latest cohort stays; other unreferenced old cohorts go")
    const readiness = await call("market_ranking_readiness")
    assert.equal(readiness.runs.length, 10)

    console.log("Daily ranking SQL checks passed: access, default-off gates, catalog EOF/idempotence/ambiguity/empty/overflow, freeze validation and race, "
        + "disjoint leases, transport back-off and resume, exact-set atomic publish, deadline miss, 500 fallback, three-run promotion, "
        + "retained approved snapshot, requalification on cap change, scheduler with Vault-only bearer, retention.")
} finally { await db.close() }
