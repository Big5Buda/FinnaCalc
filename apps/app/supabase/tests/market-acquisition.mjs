import assert from "node:assert/strict"
import { randomUUID, createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const db = new PGlite()
const key = name => createHash("sha256").update(name).digest("hex")
const lease = randomUUID()
async function claim(endpoint, name, id = randomUUID(), limit = 1, total = 24) {
    const { rows } = await db.query("select market_acquire($1,$2,$3,$4,$5) as result", [endpoint, key(name), id, limit, total])
    return rows[0].result
}
async function finish(endpoint, name, id, value, ttl, retention, cooldown = 0) {
    const { rows } = await db.query("select market_finish($1,$2,$3,$4,$5,$6,$7) as result",
        [endpoint, key(name), id, value == null ? null : JSON.stringify(value), ttl, retention, cooldown])
    return rows[0].result
}
try {
    await db.exec("create role anon; create role authenticated; create role service_role;")
    await db.exec(await readFile(new URL("../market_acquisition.sql", import.meta.url), "utf8"))
    await db.exec("set role anon;")
    await assert.rejects(claim("ticker_snapshot", "A"))
    await db.exec("reset role; set role service_role;")
    assert.equal((await claim("ticker_snapshot", "A", lease)).status, "claimed")
    assert.equal((await claim("ticker_snapshot", "A")).status, "busy")
    assert.equal((await claim("ticker_snapshot", "B")).status, "claimed")
    assert.equal(await finish("ticker_snapshot", "A", randomUUID(), { data: "wrong owner" }, 30, 90), false)
    assert.equal(await finish("ticker_snapshot", "A", lease, { data: 4 }, 30, 90), true)
    assert.deepEqual(await claim("ticker_snapshot", "A"), { status: "hit", value: { data: 4 } })
    assert.equal((await claim("tickers", "A")).status, "claimed")
    await db.exec("reset role; update market_acquisition_cache set expires_at = now() - interval '1 second'; set role service_role;")
    const renewal = randomUUID()
    assert.equal((await claim("ticker_snapshot", "A", renewal)).status, "claimed")
    assert.equal(await finish("ticker_snapshot", "A", renewal, null, 0, 0, 950), true)
    const stale = await claim("ticker_snapshot", "A")
    assert.equal(stale.status, "stale")
    assert.deepEqual(stale.value, { data: 4 })
    const throttled = await claim("ticker_snapshot", "another-snapshot")
    assert.equal(throttled.status, "limited")
    assert.ok(throttled.retryAt >= Date.now() / 1000 + 945)
    assert.equal((await claim("time_series", "different-endpoint")).status, "claimed")
    const read = await db.query("select market_read($1,$2) as value", ["ticker_snapshot", [key("A"), key("B")]])
    assert.deepEqual(read.rows[0].value, { [key("A")]: { data: 4 } })
    await db.exec("reset role; update market_endpoint_budget set cooldown_until = now() - interval '1 second'; set role service_role;")
    const fresh = await Promise.all(Array.from({ length: 120 }, (_, index) =>
        claim(index % 2 ? "tickers" : "price", "cold-" + index, randomUUID(), null)))
    assert.equal(fresh.filter(item => item.status === "claimed").length, 120)
    assert.equal((await claim("unknown", "invalid-endpoint")).status, "denied")
    const fixture = [{ symbol: "VOO", name: "Vanguard S&P 500 ETF", exchange: "ARCX", assetType: "ETF" }]
    await db.query("select market_reference_ingest($1,$2)", [JSON.stringify(fixture), 3600])
    const exact = await db.query("select market_reference($1,$2) as value", [["VOO", "JUNK"], null])
    const search = await db.query("select market_reference($1,$2) as value", [[], "Vanguard"])
    assert.deepEqual(exact.rows[0].value, fixture)
    assert.deepEqual(search.rows[0].value, fixture)
    console.log("Market SQL checks passed: access, batched reads, catalog, leases, stale retention, endpoint-specific provider cooldown, and 120 cold requests.")
} finally { await db.close() }
