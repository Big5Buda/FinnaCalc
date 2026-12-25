// Run against a disposable local PostgreSQL engine, without company data.
// node alpaca-connections.mjs /path/to/node_modules/@electric-sql/pglite/dist/index.js
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const db = new PGlite()
const hash = (s) => createHash("sha256").update(s).digest("hex")
try {
    await db.exec(`
        create schema auth;
        create table auth.users(id uuid primary key);
        create role anon;
        create role authenticated;
        create role service_role bypassrls; -- as in Supabase
    `)
    const schema = await readFile(new URL("../alpaca_connections.sql", import.meta.url), "utf8")
    await db.exec(schema)
    await db.exec(schema) // re-runnable

    const rows = async (q, p = []) => (await db.query(q, p)).rows
    const one = async (q, p = []) => (await rows(q, p))[0]
    const u1 = randomUUID(), u2 = randomUUID()
    await rows("insert into auth.users values ($1), ($2)", [u1, u2])
    const begin = (id, user, env, state) => rows("select public.alpaca_begin_attempt($1,$2,$3,$4,600)", [id, user, env, hash(state)])
    const claim = (state) => one("select * from public.alpaca_claim_callback($1)", [hash(state)])
    const complete = async (id, status, code) => (await one("select public.alpaca_complete_callback($1,$2,$3,$4) as r",
        [id, status, status === "authorized" ? null : "access_denied", code])).r
    const beginRedeem = (id, user) => one("select * from public.alpaca_begin_redeem($1,$2)", [id, user])
    const finishRedeem = async (id, user, account) => (await one("select public.alpaca_finish_redeem($1,$2,'v1:tok','trading',$3,'PA1') as r", [id, user, account])).r
    const connection = (user, env) => one("select * from public.alpaca_connections where user_id=$1 and environment=$2", [user, env])
    const attempt = (id) => one("select * from public.alpaca_oauth_attempts where id=$1", [id])

    // Happy path, single-use state, user binding, code cleared on take.
    const a1 = randomUUID()
    await begin(a1, u1, "paper", "s1")
    assert.equal((await claim("s1")).outcome, "claimed")
    assert.equal((await claim("s1")).outcome, "used")
    assert.equal(await claim("nope"), undefined)
    assert.equal(await complete(a1, "authorized", "v1:code"), true)
    assert.equal(await complete(a1, "authorized", "v1:code2"), false)
    assert.equal((await beginRedeem(a1, u2)).outcome, "not_found")
    const taken = await beginRedeem(a1, u1)
    assert.deepEqual([taken.outcome, taken.environment, taken.code_ciphertext], ["exchange", "paper", "v1:code"])
    assert.equal((await attempt(a1)).code_ciphertext, null)
    assert.equal((await beginRedeem(a1, u1)).outcome, "pending")
    assert.equal(await finishRedeem(a1, u1, "acct-1"), "connected")
    assert.equal((await connection(u1, "paper")).attempt_id, a1)
    const again = await beginRedeem(a1, u1)
    assert.deepEqual([again.outcome, again.account_id], ["connected", "acct-1"])

    // Supersession: a newer start invalidates an older attempt at any stage.
    const old = randomUUID(), fresh = randomUUID()
    await begin(old, u1, "paper", "old")
    await claim("old"); await complete(old, "authorized", "v1:old")
    assert.equal((await beginRedeem(old, u1)).outcome, "exchange")
    await begin(fresh, u1, "paper", "fresh")
    assert.equal(await finishRedeem(old, u1, "acct-old"), "superseded")
    assert.equal((await connection(u1, "paper")).account_id, "acct-1")
    await claim("fresh"); await complete(fresh, "authorized", "v1:fresh")
    await beginRedeem(fresh, u1)
    assert.equal(await finishRedeem(fresh, u1, "acct-2"), "connected")

    // Denial and disconnect.
    const denied = randomUUID()
    await begin(denied, u1, "live", "denied")
    await claim("denied")
    assert.equal(await complete(denied, "denied", null), true)
    assert.equal((await beginRedeem(denied, u1)).outcome, "denied")
    const cut = randomUUID()
    await begin(cut, u1, "live", "cut")
    await claim("cut"); await complete(cut, "authorized", "v1:cut")
    assert.equal((await one("select public.alpaca_disconnect($1,'live') as r", [u1])).r, false)
    assert.equal((await beginRedeem(cut, u1)).outcome, "canceled")
    assert.equal((await attempt(cut)).code_ciphertext, null)
    assert.equal((await connection(u1, "paper")).account_id, "acct-2")

    // Paper order claims: fenced to the connection generation, one claimant.
    const claimOrder = (user, gen, account, id, h) => one("select * from public.alpaca_claim_paper_order($1,$2,$3,$4,'AAPL','buy','1',$5)", [user, gen, account, id, h])
    assert.equal((await claimOrder(u1, a1, "acct-2", "fc-1", "h1")).outcome, "stale_connection")
    assert.equal((await claimOrder(u1, fresh, "acct-2", "fc-1", "h1")).outcome, "claimed")
    assert.equal((await claimOrder(u1, fresh, "acct-2", "fc-1", "h1")).outcome, "existing")
    assert.equal((await claimOrder(u1, fresh, "acct-2", "fc-1", "h2")).outcome, "conflict")
    assert.equal((await claimOrder(u2, fresh, "acct-2", "fc-1", "h1")).outcome, "stale_connection")

    // Roles: anon/authenticated cannot read tables or execute functions.
    for (const role of ["anon", "authenticated"]) {
        await db.exec(`set role ${role}`)
        await assert.rejects(rows("select * from public.alpaca_connections"))
        await assert.rejects(rows("select public.alpaca_disconnect($1,'paper')", [u1]))
        await db.exec("reset role")
    }

    await db.exec("set role service_role")
    assert.equal((await one("select public.alpaca_disconnect($1,'live') as r", [u2])).r, false)
    assert.equal((await one("select count(*)::int as n from public.alpaca_connections")).n, 1)
    await db.exec("reset role")

    // Cascade on account deletion.
    await rows("delete from auth.users where id=$1", [u1])
    for (const t of ["alpaca_oauth_attempts", "alpaca_connections", "alpaca_paper_orders"]) {
        assert.equal((await one(`select count(*)::int as n from public.${t} where user_id=$1`, [u1])).n, 0)
    }
    console.log("alpaca_connections.sql: ok")
} finally {
    await db.close()
}
