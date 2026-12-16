// Run against a disposable local PostgreSQL engine, without company data.
// node plaid-item-scope.mjs /path/to/node_modules/@electric-sql/pglite/dist/index.js
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const db = new PGlite()
const sql = (name) => readFile(new URL(`../${name}`, import.meta.url), "utf8")
const rejects = async (promise, pattern) => {
    await assert.rejects(promise, (error) => pattern.test(String(error?.message)))
}
try {
    await db.exec(`
        create schema auth;
        create table auth.users(id uuid primary key);
        create role anon;
        create role authenticated;
        create role service_role;
    `)
    await db.exec(await sql("plaid_items.sql"))
    await db.exec(await sql("plaid_item_limit.sql"))

    const a = randomUUID(), b = randomUUID()
    await db.query("insert into auth.users values ($1), ($2)", [a, b])
    // Legacy rows, written before the migration.
    await db.query(`insert into plaid_items(user_id, item_id, access_token, institution) values
        ($1, 'legacy-sandbox', 'access-sandbox-1', 'S'),
        ($1, 'legacy-production', 'access-production-2', 'P'),
        ($1, 'legacy-unknown', 'opaque-token', 'U')`, [a])

    const scope = await sql("plaid_item_scope.sql")
    await db.exec(scope)
    await db.exec(scope) // idempotent

    const rows = async () => (await db.query("select item_id, plaid_env, product from plaid_items order by item_id")).rows
    assert.deepEqual(await rows(), [
        { item_id: "legacy-production", plaid_env: "production", product: "transactions" },
        { item_id: "legacy-sandbox", plaid_env: "sandbox", product: "transactions" },
        { item_id: "legacy-unknown", plaid_env: null, product: "transactions" },
    ])

    // Pre-migration writer (four-argument function) still works; env comes from the token.
    await db.query("select save_plaid_item_with_limit($1, 'old-writer', 'access-sandbox-9', 'O')", [b])
    assert.equal((await db.query("select plaid_env, product from plaid_items where item_id='old-writer'")).rows[0].plaid_env, "sandbox")

    const save = (user, item, token, max, env, product) => db.query(
        "select save_plaid_item_scoped($1, $2, $3, 'I', $4, $5, $6)", [user, item, token, max, env, product])

    // Caps are per environment and product: user a already holds one sandbox bank.
    await save(a, "sb-2", "access-sandbox-3", 2, "sandbox", "transactions")
    await rejects(save(a, "sb-3", "access-sandbox-4", 2, "sandbox", "transactions"), /plaid_connection_limit_reached/)
    await save(a, "inv-1", "access-sandbox-5", 2, "sandbox", "investments")
    await save(a, "inv-2", "access-sandbox-6", 2, "sandbox", "investments")
    await rejects(save(a, "inv-3", "access-sandbox-7", 2, "sandbox", "investments"), /plaid_connection_limit_reached/)
    await save(a, "prod-2", "access-production-8", 2, "production", "transactions")
    // An allowance below two is floored, never trusted lower or higher.
    await rejects(save(a, "prod-3", "access-production-10", 1, "production", "transactions"), /plaid_connection_limit_reached/)

    // Ownership, scope and token-environment checks.
    await rejects(save(b, "sb-2", "access-sandbox-3", 5, "sandbox", "transactions"), /item_owned_by_another_account/)
    await rejects(save(a, "sb-2", "access-sandbox-3", 5, "sandbox", "investments"), /item_scope_conflict/)
    await rejects(save(b, "mismatch", "access-production-11", 5, "sandbox", "transactions"), /invalid_plaid_scope/)
    await rejects(save(b, "bad-env", "access-sandbox-12", 5, "development", "transactions"), /invalid_plaid_scope/)
    // Re-link of an owned Item updates its token without consuming a slot.
    await save(a, "sb-2", "access-sandbox-13", 2, "sandbox", "transactions")
    assert.equal((await db.query("select access_token from plaid_items where item_id='sb-2'")).rows[0].access_token, "access-sandbox-13")

    // Balance cooldown: claimed once per window, only for this environment's Transactions Items.
    const claim = async (ids, env) => (await db.query("select * from claim_plaid_balance_refresh($1, $2, $3, 300) as item_id", [a, ids, env])).rows.map((r) => r.item_id).sort()
    assert.deepEqual(await claim(["legacy-sandbox", "sb-2", "inv-1", "legacy-production"], "sandbox"), ["legacy-sandbox", "sb-2"])
    assert.deepEqual(await claim(["legacy-sandbox", "sb-2"], "sandbox"), [])
    await db.query("update plaid_items set balance_refreshed_at = now() - interval '301 seconds' where item_id = 'sb-2'")
    assert.deepEqual(await claim(["legacy-sandbox", "sb-2"], "sandbox"), ["sb-2"])

    // Deleting an auth user with Items is refused; after rows are gone it succeeds.
    await rejects(db.query("delete from auth.users where id = $1", [b]), /foreign key|violates/)
    await db.query("delete from plaid_items where user_id = $1", [b])
    await db.query("delete from auth.users where id = $1", [b])
    const fks = (await db.query(`select confdeltype from pg_constraint
        where conrelid = 'public.plaid_items'::regclass and contype = 'f'`)).rows
    assert.deepEqual(fks, [{ confdeltype: "r" }])

    // Only the server role may call the functions.
    for (const fn of ["save_plaid_item_scoped(uuid,text,text,text,integer,text,text)", "claim_plaid_balance_refresh(uuid,text[],text,integer)"]) {
        for (const role of ["anon", "authenticated"]) {
            assert.equal((await db.query(`select has_function_privilege('${role}', 'public.${fn}', 'execute') as ok`)).rows[0].ok, false)
        }
        assert.equal((await db.query(`select has_function_privilege('service_role', 'public.${fn}', 'execute') as ok`)).rows[0].ok, true)
    }
    console.log("plaid_item_scope.sql: all checks passed")
} finally {
    await db.close()
}
