// Run against a disposable local PostgreSQL engine, without company data.
// node billing-customers.mjs /path/to/node_modules/@electric-sql/pglite/dist/index.js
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
    `)
    await db.exec(await readFile(new URL("../billing_entitlements.sql", import.meta.url), "utf8"))
    await db.exec(await readFile(new URL("../billing_customers.sql", import.meta.url), "utf8"))
    // Idempotent: the file can be run twice.
    await db.exec(await readFile(new URL("../billing_customers.sql", import.meta.url), "utf8"))

    const user = randomUUID(), other = randomUUID()
    await db.query("insert into auth.users values ($1), ($2)", [user, other])
    const reserve = async (u, t, s = 60) => (await db.query(
        "select * from public.reserve_billing_checkout($1, $2, $3)", [u, t, s])).rows[0]
    const fn = async (name, ...args) => Object.values((await db.query(
        `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(", ")}) as v`, args)).rows[0])[0]

    const a = randomUUID(), b = randomUUID()
    assert.deepEqual(await reserve(user, a), { out_granted: true, out_customer_id: null })
    assert.deepEqual(await reserve(user, b), { out_granted: false, out_customer_id: null }, "second holder refused")
    assert.equal((await reserve(other, b)).out_granted, true, "leases are per account")

    assert.equal(await fn("set_billing_customer", user, b, "cus_x"), false, "non-holder cannot set the customer")
    assert.equal(await fn("set_billing_customer", user, a, "cus_1"), true)
    assert.equal(await fn("set_billing_customer", user, a, "cus_2"), false, "a stored customer is never replaced")
    assert.equal(await fn("extend_billing_checkout", user, a, 60), true, "holder extends")
    assert.equal(await fn("extend_billing_checkout", user, b, 60), false, "non-holder cannot extend")

    // Expire A's lease: B takes over, A can no longer extend or set anything.
    await db.query("update public.billing_customers set checkout_lease_expires_at = now() - interval '1 second' where user_id = $1", [user])
    assert.deepEqual(await reserve(user, b), { out_granted: true, out_customer_id: "cus_1" }, "expired lease is taken over, customer kept")
    assert.equal(await fn("extend_billing_checkout", user, a, 60), false, "outlived lease is refused")
    await fn("release_billing_checkout", user, a)
    assert.equal((await reserve(user, randomUUID())).out_granted, false, "stale release does not free B's lease")
    await fn("release_billing_checkout", user, b)
    assert.equal((await reserve(user, randomUUID())).out_granted, true, "holder release frees it")

    // Ordered entitlement writes.
    const record = async (sub, status, observedAt, u = user) => (await db.query(
        "select public.record_stripe_entitlement($1::jsonb, $2::timestamptz) as r",
        [JSON.stringify({ user_id: u, stripe_customer_id: u === user ? "cus_1" : "cus_other", stripe_subscription_id: sub, tier: "pro", status,
            billing_interval: "monthly", current_period_end: "2099-01-01T00:00:00Z" }), observedAt])).rows[0].r
    const stored = async (u = user) => (await db.query(
        "select stripe_subscription_id, status from public.billing_entitlements where user_id = $1", [u])).rows[0]
    assert.equal(await record("sub_1", "active", "2026-12-01T00:00:01Z"), "recorded")
    assert.equal(await record("sub_1", "canceled", "2026-12-01T00:00:03Z"), "recorded")
    assert.equal(await record("sub_1", "active", "2026-12-01T00:00:02Z"), "stale", "an older read finishing late is refused")
    assert.equal(await record("sub_1", "active", "2026-12-01T00:00:04Z"), "terminal_kept", "a canceled subscription never revives")
    assert.deepEqual(await stored(), { stripe_subscription_id: "sub_1", status: "canceled" })
    assert.equal(await record("sub_2", "active", "2026-12-01T00:00:05Z"), "recorded", "a new subscription replaces an ended one")
    assert.equal(await record("sub_1", "canceled", "2026-12-01T00:00:06Z"), "kept_live_subscription",
        "an old subscription's late deletion never ends the live plan")
    assert.equal(await record("sub_2", "past_due", "2026-12-01T00:00:07Z"), "recorded")
    assert.equal(await record("sub_2", "active", "2026-12-01T00:00:08Z"), "recorded", "live states may move both ways")
    assert.deepEqual(await stored(), { stripe_subscription_id: "sub_2", status: "active" })
    assert.equal(await record("sub_1", "active", "2026-12-01T00:00:07.5Z"), "stale",
        "a delayed live snapshot of an older subscription never replaces a newer read of the current one")
    assert.equal(await record("sub_3", "active", "2026-12-01T00:00:06Z"), "stale", "older read of another live subscription")
    assert.deepEqual(await stored(), { stripe_subscription_id: "sub_2", status: "active" })
    assert.equal(await record("sub_x", "active", "2026-12-01T00:00:01Z", other), "recorded", "per account")

    const grants = (await db.query(`
        select p.proname, r.rolname from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        cross join pg_roles r
        where n.nspname = 'public' and (p.proname like '%billing%' or p.proname = 'record_stripe_entitlement')
          and r.rolname in ('anon', 'authenticated') and has_function_privilege(r.oid, p.oid, 'execute')`)).rows
    assert.deepEqual(grants, [], "anon/authenticated cannot execute billing functions")
    assert.equal((await db.query("select relrowsecurity from pg_class where relname = 'billing_customers'")).rows[0].relrowsecurity, true)
    assert.ok(grants.length === 0)
    console.log("billing_customers: all checks passed")
} finally {
    await db.close()
}
