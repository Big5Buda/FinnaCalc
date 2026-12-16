// Local embedded PostgreSQL only. No production database or vendor credentials.
// Runs supabase/snaptrade_key_isolation.sql against both the bootstrap shape
// (unique st_user_id from snaptrade_users.sql) and the live production shape
// (no st_user_id unique index), twice each, plus a duplicate-ID abort case.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const scratch = await mkdtemp(join(tmpdir(), "finnacalc-snaptrade-isolation-"))
const test = "FINNACALC-TEST-PKUEY"
const production = "FINNACALC-DRGER"
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`
let checks = 0
function check(actual, expected, label) { assert.deepEqual(actual, expected, label); checks++ }
async function rejects(db, sql, text) { await assert.rejects(db.exec(sql), new RegExp(text)); checks++ }
const sql = name => readFile(join(app, "supabase", name), "utf8")

async function fresh(PGlite, { productionShape }) {
    const db = await PGlite.create()
    await db.exec(`create role anon; create role authenticated; create role service_role;
        create schema auth; create table auth.users(id uuid primary key);`)
    await db.exec(await sql("snaptrade_users.sql"))
    await db.exec(await sql("snaptrade_key_ownership.sql"))
    // Live shape verified by the coordinator: no unique index on st_user_id.
    if (productionShape) await db.exec("alter table public.snaptrade_users drop constraint snaptrade_users_st_user_id_key")
    for (let n = 1; n <= 6; n++) await db.query("insert into auth.users values ($1)", [id(n)])
    // Live inventory: three Test mappings and one production mapping.
    for (let n = 1; n <= 3; n++) await db.query("insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values($1,$2,$3,$4)",
        [id(n), `test-${n}`, `fixture-secret-${n}`, test])
    await db.query("insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values($1,'prod-4','fixture-four',$2)", [id(4), production])
    return db
}
const rows = async db => (await db.query("select user_id,client_id,st_user_id,st_user_secret from snaptrade_users order by user_id,client_id")).rows
const pk = async db => (await db.query(`select array_agg(a.attname::text order by k.ord) as cols
    from pg_constraint c cross join lateral unnest(c.conkey) with ordinality k(attnum, ord)
    join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum
    where c.conrelid='public.snaptrade_users'::regclass and c.contype='p'`)).rows[0].cols
const stUnique = async db => (await db.query(`select count(*)::int as n from pg_index i join pg_attribute a
    on a.attrelid=i.indrelid and a.attnum=i.indkey[0] where i.indrelid='public.snaptrade_users'::regclass
    and i.indisunique and i.indnkeyatts=1 and a.attname='st_user_id'`)).rows[0].n

try {
    execFileSync("npm", ["install", "--prefix", scratch, "--no-save", "--package-lock=false",
        "--ignore-scripts", "--no-audit", "--no-fund", "@electric-sql/pglite@0.5.8"], { stdio: "pipe" })
    const { PGlite } = createRequire(join(scratch, "package.json"))("@electric-sql/pglite")
    const migration = await sql("snaptrade_key_isolation.sql")

    for (const productionShape of [false, true]) {
        const shape = productionShape ? "production shape" : "bootstrap shape"
        const db = await fresh(PGlite, { productionShape })
        try {
            const before = await rows(db)
            check(await pk(db), ["user_id"], `${shape}: starts with user_id primary key`)
            await db.exec(migration)
            await db.exec(migration)
            check(await rows(db), before, `${shape}: rows preserved byte for byte across two applications`)
            check(await pk(db), ["user_id", "client_id"], `${shape}: composite primary key`)
            check(await stUnique(db), 1, `${shape}: exactly one unique st_user_id index`)

            // A production-mapped user gets a separate Test session; production row untouched.
            await db.query("insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values($1,'test-4','fixture-test-four',$2)", [id(4), test])
            check((await rows(db)).filter(r => r.user_id === id(4)).map(r => r.client_id).sort(), [production, test].sort(), `${shape}: both keys' sessions coexist`)
            await rejects(db, `insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values('${id(4)}','test-4b','x','${test}')`, "duplicate key")
            await rejects(db, `insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values('${id(5)}','prod-4','x','${test}')`, "duplicate key")
            // Pre-isolation writers using ON CONFLICT (user_id) now fail without writing.
            await rejects(db, `insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values('${id(6)}','old-6','x','${test}')
                on conflict (user_id) do nothing`, "no unique or exclusion constraint")

            // Guards: direct deletes, cascades and ownership changes still refused.
            await rejects(db, `delete from snaptrade_users where user_id='${id(4)}' and client_id='${test}'`, "requires_verified_owner_deletion")
            await rejects(db, `delete from auth.users where id='${id(4)}'`, "requires_verified_owner_deletion")
            await rejects(db, `update snaptrade_users set client_id='${production}' where user_id='${id(1)}'`, "ownership_is_immutable")
            check((await db.query("select relrowsecurity as rls from pg_class where oid='public.snaptrade_users'::regclass")).rows[0].rls, true, `${shape}: RLS retained`)
            const privileges = (await db.query(`select role,
                has_function_privilege(role, 'public.delete_snaptrade_session(uuid,text,text)', 'execute') as allowed
                from (values ('anon'), ('authenticated'), ('service_role')) roles(role) order by role`)).rows
            check(privileges, [{ role: "anon", allowed: false }, { role: "authenticated", allowed: false },
                { role: "service_role", allowed: true }], `${shape}: only service role can call the deletion RPC`)

            // Exact-owner RPC deletes: one key's delete never touches the other key's row.
            const count = async () => (await rows(db)).length
            const total = await count()
            await rejects(db, `select delete_snaptrade_session('${id(4)}','${test}','prod-4')`, "owner_changed")
            await rejects(db, `select delete_snaptrade_session('${id(4)}',null,'test-4')`, "owner_required")
            await db.exec(`select delete_snaptrade_session('${id(1)}','${production}','test-1')`)
            check(await count(), total, `${shape}: deletion under a key with no session is a no-op`)
            await db.exec(`set role service_role; select public.delete_snaptrade_session('${id(4)}','${test}','test-4');
                select public.delete_snaptrade_session('${id(4)}','${test}','test-4'); reset role;`)
            check((await rows(db)).filter(r => r.user_id === id(4)).map(r => [r.client_id, r.st_user_id]), [[production, "prod-4"]],
                `${shape}: active-key disconnect and retry remove only that key's row`)
            // Account deletion: every session removed by exact owner, then the cascade succeeds.
            await db.exec(`select delete_snaptrade_session('${id(4)}','${production}','prod-4'); delete from auth.users where id='${id(4)}';`)
            check((await db.query(`select count(*)::int as n from auth.users where id='${id(4)}'`)).rows[0].n, 0, `${shape}: account deletion after all sessions removed`)
        } finally { await db.close() }
    }

    // A pre-existing duplicate st_user_id aborts the whole migration unchanged.
    const db = await fresh(PGlite, { productionShape: true })
    try {
        await db.query("insert into snaptrade_users(user_id,st_user_id,st_user_secret,client_id) values($1,'test-1','dup',$2)", [id(5), test])
        await rejects(db, migration, "could not create unique index|duplicate key")
        await db.exec("rollback").catch(() => {})
        check(await pk(db), ["user_id"], "duplicate st_user_id: primary key unchanged")
        check(await stUnique(db), 0, "duplicate st_user_id: no index created")
    } finally { await db.close() }

    console.log(`PASS: ${checks} SnapTrade key-isolation SQL checks (bootstrap and production shapes, reapply, guards, exact-owner RPC).`)
} finally {
    await rm(scratch, { recursive: true, force: true })
}
