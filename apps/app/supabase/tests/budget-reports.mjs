// Run against a disposable local PostgreSQL engine, without company data.
// node budget-reports.mjs /path/to/node_modules/@electric-sql/pglite/dist/index.js
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const db = new PGlite()
try {
    await db.exec(`
        create schema auth;
        create table auth.users(id uuid primary key);
        create role anon;
        create role authenticated;
        create role service_role;
        create schema cron;
        create table cron.jobs(name text, schedule text, statement text);
        create function cron.schedule(text, text, text) returns bigint language sql
        as $$ insert into cron.jobs values ($1, $2, $3) returning 1::bigint $$;
    `)
    await db.exec(await readFile(new URL("../apple_subscription_entitlements.sql", import.meta.url), "utf8"))
    await db.exec(await readFile(new URL("../billing_entitlements.sql", import.meta.url), "utf8"))
    const priorApple = randomUUID(), priorStripe = randomUUID(), unrelated = randomUUID(), incomplete = randomUUID()
    await db.query("insert into auth.users values ($1), ($2), ($3), ($4)", [priorApple, priorStripe, unrelated, incomplete])
    const apple = (user, tier, active = true) => db.query(`
        insert into public.apple_subscription_entitlements
          (environment, original_transaction_id, user_id, transaction_id, product_id, tier, expires_at, active)
        values ('Production', $1, $2, $1, 'test', $3, now() - interval '1 day', $4)
        on conflict (environment, original_transaction_id) do update set tier = excluded.tier, active = excluded.active
    `, [user, user, tier, active])
    const stripe = (user, tier, status) => db.query(`
        insert into public.billing_entitlements(user_id, stripe_subscription_id, tier, status)
          values ($1, 'sub_test', $2, $3)
        on conflict (user_id) do update set tier = excluded.tier, status = excluded.status
    `, [user, tier, status])
    await apple(priorApple, "plus", false)
    await stripe(priorStripe, "pro", "past_due")
    await apple(unrelated, "trader")
    await stripe(incomplete, "plus", "incomplete_expired")
    const schema = await readFile(new URL("../budget_reports.sql", import.meta.url), "utf8")
    // PGlite executes the SQL functions, tables and grants. Its scheduler is
    // represented by a recorder so the actual registered cleanup can run below.
    await db.exec(schema.replace("create extension if not exists pg_cron with schema pg_catalog;", ""))
    const rows = async (query, params = []) => (await db.query(query, params)).rows
    const rpc = async (fn, args) => {
        const placeholder = args.map((_, index) => "$" + (index + 1)).join(",")
        return (await rows(`select public.${fn}(${placeholder}) as result`, args))[0].result
    }
    const a = randomUUID(), b = randomUUID(), deepFirst = randomUUID(), quickFirst = randomUUID()
    await rows("insert into auth.users values ($1), ($2), ($3), ($4)", [a, b, deepFirst, quickFirst])
    const claim = (user, lease, id, key, hash, trigger = "open", paid = false, depth = "quick", zone = "America/Chicago", context = "one") =>
        rpc("claim_budget_report", [user, lease, id, key, hash, depth, trigger, zone, paid, context])
    const prepare = (user, lease, answer) => rpc("prepare_budget_report", [user, lease, answer, JSON.stringify({ question: "Budget report", removed: [] })])
    const accept = (user, lease, id, paid = false) => rpc("accept_budget_report", [user, lease, id, paid])
    const state = async (user) => (await rows("select * from public.budget_report_access where user_id = $1", [user]))[0]
    const expire = async (user) => rows("update public.budget_report_access set lease_until = now() - interval '1 second' where user_id = $1", [user])

    const failedLease = randomUUID()
    assert.equal((await claim(a, failedLease, randomUUID(), "initial-key", "a1")).status, "claimed")
    assert.equal((await rpc("finish_budget_report", [a, failedLease, null])).status, "released")
    assert.equal((await state(a)).last_quick_at, null)
    assert.equal((await state(a)).manual_at, null)
    const initial = randomUUID(), initialLease = randomUUID()
    const [first, rival] = await Promise.all([
        claim(a, initialLease, initial, "initial-key", "a1", "manual"),
        claim(a, randomUUID(), randomUUID(), "initial-key", "a1"),
    ])
    assert.deepEqual([first.status, rival.status], ["claimed", "busy"])
    assert.equal((await state(a)).lease_mode, "initial")
    const legacyLease = randomUUID()
    assert.equal((await claim(b, legacyLease, randomUUID(), "initial-key", "a1", "legacy")).status, "claimed")
    assert.equal((await state(b)).lease_mode, "initial")
    const legacyReport = await rpc("finish_budget_report", [b, legacyLease, "Legacy initial report."])
    assert.equal(legacyReport.firstFreeReport, true)
    assert.equal(legacyReport.manualAvailable, true)
    const staged = await prepare(a, initialLease, "Own initial report.")
    assert.equal(staged.status, "prepared")
    assert.equal(staged.answer, undefined)
    assert.equal((await state(a)).last_quick_at, null)
    assert.equal((await accept(b, initialLease, initial)).status, "expired")
    assert.equal((await claim(a, randomUUID(), initial, "initial-key", "a1", "manual")).lease, initialLease)

    const acknowledgments = await Promise.all([accept(a, initialLease, initial), accept(a, initialLease, initial)])
    assert.deepEqual(acknowledgments.map((value) => value.status), ["complete", "cached"])
    assert.equal(acknowledgments[0].firstFreeReport, true)
    assert.equal(acknowledgments[0].manualAvailable, true)
    assert.equal((await state(a)).manual_at, null)
    assert.ok((await state(a)).last_quick_at)
    assert.ok(acknowledgments[0].audit)
    assert.equal(acknowledgments[1].audit, undefined)
    assert.equal((await claim(a, randomUUID(), randomUUID(), "initial-key", "a1", "manual")).status, "cached")
    assert.equal((await claim(a, randomUUID(), randomUUID(), "changed-early", "a2")).status, "deferred")
    assert.equal((await state(a)).time_zone, "America/Chicago")

    const abandonedLease = randomUUID()
    assert.equal((await claim(a, abandonedLease, randomUUID(), "abandoned", "a2", "manual")).status, "claimed")
    assert.equal((await prepare(a, abandonedLease, "Abandoned report.")).status, "prepared")
    assert.equal((await state(a)).manual_at, null)
    await expire(a)
    const manual = randomUUID(), manualLease = randomUUID()
    assert.equal((await claim(a, manualLease, manual, "manual-key", "a2", "manual")).status, "claimed")
    assert.equal((await rpc("finish_budget_report", [a, abandonedLease, "stale"])).status, "expired")
    assert.equal((await rpc("finish_budget_report", [a, manualLease, null])).status, "released")
    assert.equal((await state(a)).manual_at, null)
    assert.equal((await claim(a, manualLease, manual, "manual-key", "a2", "manual")).status, "claimed")
    await prepare(a, manualLease, "Own updated report.")
    const consumed = await accept(a, manualLease, manual)
    assert.equal(consumed.manualAvailable, false)
    assert.equal(consumed.firstFreeReport, false)
    assert.equal((await claim(a, randomUUID(), manual, "manual-key", "a2", "manual")).status, "cached")
    assert.equal((await claim(a, randomUUID(), manual, "initial-key", "a1", "manual")).status, "spent")
    assert.equal((await claim(a, randomUUID(), randomUUID(), "new-context", "a3", "manual")).status, "spent")

    await rows("update public.budget_report_access set last_report_at = now() - interval '14 days' where user_id = $1", [a])
    assert.equal((await claim(a, randomUUID(), randomUUID(), "new-day-only", "a2")).status, "deferred")
    const weeklyLease = randomUUID()
    assert.equal((await claim(a, weeklyLease, randomUUID(), "week-key", "a3")).status, "claimed")
    assert.equal((await rpc("finish_budget_report", [a, weeklyLease, "Weekly updated report."])).manualAvailable, false)
    assert.equal((await claim(a, randomUUID(), randomUUID(), "another-context", "a4", "open", false, "quick", "Asia/Tokyo")).status, "deferred")
    assert.equal((await state(a)).time_zone, "America/Chicago")

    const paidLease = randomUUID(), paid = randomUUID()
    assert.equal((await claim(a, paidLease, paid, "paid-deep", "a4", "manual", true, "deep")).status, "claimed")
    await prepare(a, paidLease, "Deep report.")
    assert.equal((await accept(a, paidLease, paid, true)).status, "complete")
    assert.equal((await accept(a, paidLease, paid)).status, "expired")
    const downgradedLease = randomUUID(), downgraded = randomUUID()
    await claim(a, downgradedLease, downgraded, "another-paid", "a5", "manual", true, "deep")
    await prepare(a, downgradedLease, "Another deep report.")
    assert.equal((await accept(a, downgradedLease, downgraded)).status, "entitlement_changed")
    assert.equal((await claim(a, randomUUID(), randomUUID(), "post-downgrade", "a5", "manual")).status, "spent")
    assert.equal((await state(b)).manual_at, null)

    const hadSubscription = async (user) => await rpc("budget_report_had_subscription", [user])
    assert.equal(await hadSubscription(priorApple), true)
    assert.equal(await hadSubscription(priorStripe), true)
    assert.equal(await hadSubscription(unrelated), false)
    assert.equal(await hadSubscription(incomplete), false)

    const afterPurchase = randomUUID(), beforeConfirmation = randomUUID()
    await rows("insert into auth.users values ($1), ($2)", [afterPurchase, beforeConfirmation])
    await stripe(afterPurchase, "plus", "active")
    await stripe(afterPurchase, "trader", "canceled")
    assert.equal(await hadSubscription(afterPurchase), true)
    for (const user of [priorApple, priorStripe, afterPurchase]) {
        const request = randomUUID(), lease = randomUUID()
        assert.equal((await claim(user, lease, request, "first-after-paid", "one", "manual")).status, "claimed")
        assert.equal((await prepare(user, lease, "First report after downgrade.")).manualAvailable, false)
        const report = await accept(user, lease, request)
        assert.equal(report.status, "complete")
        assert.equal(report.firstFreeReport, false)
        assert.equal(report.manualAvailable, false)
        assert.equal((await claim(user, randomUUID(), randomUUID(), "extra", "two", "manual")).status, "spent")
    }

    for (const [user, depth] of [[deepFirst, "deep"], [quickFirst, "quick"]]) {
        await apple(user, "pro")
        const paidRequest = randomUUID(), priorPaidLease = randomUUID()
        assert.equal((await claim(user, priorPaidLease, paidRequest, "first-paid", "p1", "manual", true, depth)).status, "claimed")
        await prepare(user, priorPaidLease, "First paid report.")
        const paidReport = await accept(user, priorPaidLease, paidRequest, true)
        assert.equal(paidReport.firstFreeReport, false)
        assert.equal(paidReport.manualAvailable, false)
        assert.equal(Boolean((await state(user)).last_quick_at), depth === "quick")
        assert.ok((await state(user)).last_report_at)
        assert.equal((await claim(user, randomUUID(), randomUUID(), "changed-paid", "p2", "open", true)).status, "deferred")
        await apple(user, "trader", false)
        assert.equal((await claim(user, randomUUID(), randomUUID(), "post-downgrade-open", "f1")).status, "deferred")
        assert.equal((await claim(user, randomUUID(), randomUUID(), "post-downgrade-manual", "f1", "manual")).status, "spent")
        await rows("update public.budget_report_access set last_report_at = now() - interval '14 days' where user_id = $1", [user])
        const newScope = await claim(user, randomUUID(), randomUUID(), "other-context", "p2", "open", false, "quick", "America/Chicago", "two")
        assert.equal(newScope.status, "deferred")
        assert.equal(newScope.observationUpdated, true)
        assert.equal((await claim(user, randomUUID(), randomUUID(), "prior-scope-unchanged", "p1")).status, "deferred")
        assert.equal((await claim(user, randomUUID(), randomUUID(), "other-context-unchanged", "p2", "open", false, "quick", "America/Chicago", "two")).status, "deferred")
        assert.equal((await claim(user, randomUUID(), randomUUID(), "other-context-changed", "p3", "open", false, "quick", "America/Chicago", "two")).status, "claimed")
    }

    const before = randomUUID(), firstBefore = randomUUID()
    await claim(beforeConfirmation, before, firstBefore, "first", "first")
    await prepare(beforeConfirmation, before, "Initial.");
    assert.equal((await accept(beforeConfirmation, before, firstBefore)).manualAvailable, true)
    const pendingLease = randomUUID(), pendingRequest = randomUUID()
    await claim(beforeConfirmation, pendingLease, pendingRequest, "before-purchase", "extra", "manual")
    await prepare(beforeConfirmation, pendingLease, "Extra.")
    await apple(beforeConfirmation, "plus")
    await apple(beforeConfirmation, "trader", false)
    assert.equal((await accept(beforeConfirmation, pendingLease, pendingRequest)).status, "entitlement_changed")
    assert.equal((await state(beforeConfirmation)).manual_at, null)
    assert.equal((await claim(beforeConfirmation, randomUUID(), randomUUID(), "new-extra", "other", "manual")).status, "spent")

    const traderInitial = randomUUID(), traderLease = randomUUID()
    await claim(unrelated, traderLease, traderInitial, "trader-first", "trader-first")
    assert.equal((await rpc("finish_budget_report", [unrelated, traderLease, "First report."])).firstFreeReport, true)
    for (const week of [1, 2, 3]) {
        await rows("update public.budget_report_access set last_report_at = now() - interval '14 days' where user_id = $1", [unrelated])
        const lease = randomUUID()
        assert.equal((await claim(unrelated, lease, randomUUID(), "week" + week, "hash" + week)).status, "claimed")
        assert.equal((await rpc("finish_budget_report", [unrelated, lease, "Weekly."])).manualAvailable, true)
    }
    const finalExtra = randomUUID()
    assert.equal((await claim(unrelated, finalExtra, randomUUID(), "extra", "finally", "manual")).status, "claimed")
    assert.equal((await rpc("finish_budget_report", [unrelated, finalExtra, "Lifetime extra."])).manualAvailable, false)

    await rows("update public.budget_report_results set created_at = now() - interval '31 days' where user_id = $1", [a])
    const [job] = await rows("select * from cron.jobs where name = 'budget-report-cache-retention-30-days'")
    await db.exec(job.statement)
    assert.equal((await rows("select * from public.budget_report_results where user_id = $1", [a])).length, 0)
    assert.ok((await state(a)).manual_at)
    const [privilege] = await rows("select has_function_privilege('authenticated', 'public.accept_budget_report(uuid, uuid, uuid, boolean)', 'EXECUTE') as granted")
    assert.equal(privilege.granted, false)
    await rows("delete from auth.users where id = $1", [a])
    assert.equal(await state(a), undefined)
    console.log("Budget report SQL passed: failed initial and manual retry, competing claims, preparation/acceptance, expiry, exact replay, account isolation, weekly policy, paid lifecycle and backfill, Investing Plus, several Sundays, context isolation, retention and grants.")
} finally {
    await db.close()
}
