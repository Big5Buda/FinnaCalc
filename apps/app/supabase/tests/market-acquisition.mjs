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
    assert.equal((await claim("ticker_snapshot", "B")).status, "limited")
    assert.equal((await claim("ticker_snapshot", "B", randomUUID(), 2)).status, "denied")
    assert.equal(await finish("ticker_snapshot", "A", randomUUID(), { data: "wrong owner" }, 30, 90), false)
    assert.equal(await finish("ticker_snapshot", "A", lease, { data: 4 }, 30, 90), true)
    assert.deepEqual(await claim("ticker_snapshot", "A"), { status: "hit", value: { data: 4 } })
    assert.equal((await claim("tickers", "A")).status, "claimed")
    await db.exec("reset role; update market_acquisition_cache set expires_at = now() - interval '1 second'; set role service_role;")
    const stale = await claim("ticker_snapshot", "A")
    assert.equal(stale.status, "stale")
    assert.deepEqual(stale.value, { data: 4 })
    assert.ok(stale.retryAt >= Date.now() / 1000)
    await db.exec("reset role; update market_endpoint_budget set calls=array[now() - interval '61 seconds']; set role service_role;")
    const queuedLease = randomUUID()
    const queued = await claim("ticker_snapshot", "B", queuedLease)
    assert.equal(queued.status, "claimed", "the oldest disjoint symbol gains the reopened credit")
    await finish("ticker_snapshot", "B", queuedLease, null, 0, 0)
    await db.exec("reset role; update market_endpoint_budget set calls=array[now() - interval '61 seconds']; set role service_role;")
    const renewal = randomUUID()
    assert.equal((await claim("ticker_snapshot", "A", renewal)).status, "claimed")
    assert.equal(await finish("ticker_snapshot", "A", renewal, null, 0, 0, 75), true)
    assert.equal((await claim("ticker_snapshot", "B")).status, "limited")
    assert.equal((await claim("time_series", "dataset-rate-limited")).status, "limited")
    const read = await db.query("select market_read($1,$2) as value", ["ticker_snapshot", [key("A"), key("B")]])
    assert.deepEqual(read.rows[0].value, { [key("A")]: { data: 4 } })
    await db.exec("reset role; update market_endpoint_budget set calls='{}', cooldown_until=null; delete from market_acquisition_waiter; set role service_role;")
    const small = await Promise.all(Array.from({ length: 200 }, (_, index) => claim("time_series", "cold-" + index, randomUUID(), 4)))
    assert.equal(small.filter(item => item.status === "claimed").length, 4)
    assert.equal(small.filter(item => item.status === "limited").length, 196)
    await db.exec("reset role; update market_endpoint_budget set calls='{}', cooldown_until=null; delete from market_acquisition_waiter; set role service_role;")
    const large = await Promise.all(Array.from({ length: 500 }, (_, index) => claim(
        index % 2 ? "tickers" : "price", "cold-" + index, randomUUID(), index % 2 ? 16 : 8, 20)))
    assert.equal(large.filter(item => item.status === "claimed").length, 20)
    assert.equal(large.filter(item => item.status === "limited").length, 480)
    await db.exec("reset role; update market_endpoint_budget set calls='{}', cooldown_until=null; delete from market_acquisition_waiter; set role service_role;")
    assert.equal((await claim("price", "over-price", randomUUID(), 51, 87)).status, "denied")
    assert.equal((await claim("time_series", "over-series", randomUUID(), 21, 87)).status, "denied")
    assert.equal((await claim("price", "over-total", randomUUID(), 50, 88)).status, "denied")
    const upgraded = await Promise.all(Array.from({ length: 80 }, (_, index) =>
        claim(index < 55 ? "price" : "time_series", "opt-in-" + index, randomUUID(), index < 55 ? 50 : 20, 65)))
    assert.equal(upgraded.filter(item => item.status === "claimed").length, 65)
    assert.equal(upgraded.slice(0, 55).filter(item => item.status === "claimed").length, 50)
    await db.exec("reset role; update market_endpoint_budget set calls='{}', cooldown_until=null; delete from market_acquisition_waiter; set role service_role;")
    const priorityClaim = async (name, priority) => (await db.query(
        "select market_acquire('time_series',$1,$2,1,24,$3) as result", [key(name), randomUUID(), priority]
    )).rows[0].result
    assert.equal((await priorityClaim("first", 2)).status, "claimed")
    assert.equal((await priorityClaim("background", 0)).status, "limited")
    assert.equal((await priorityClaim("screen", 2)).status, "limited")
    assert.equal((await priorityClaim("screen", 2)).status, "limited")
    await db.exec("reset role; update market_endpoint_budget set calls=array[now() - interval '61 seconds']; set role service_role;")
    assert.equal((await priorityClaim("later-screen", 2)).status, "limited")
    assert.equal((await priorityClaim("screen", 2)).status, "claimed")
    assert.equal((await priorityClaim("screen", 2)).status, "busy")
    const fixture = [{ symbol: "VOO", name: "Vanguard S&P 500 ETF", exchange: "ARCX", assetType: "ETF" }]
    await db.query("select market_reference_ingest($1,$2)", [JSON.stringify(fixture), 3600])
    const exact = await db.query("select market_reference($1,$2) as value", [["VOO", "JUNK"], null])
    const search = await db.query("select market_reference($1,$2) as value", [[], "Vanguard"])
    assert.deepEqual(exact.rows[0].value, fixture)
    assert.deepEqual(search.rows[0].value, fixture)
    console.log("Market SQL checks passed: access, batched reads, catalog, leases, stale retention, aggregate cooldown, and 200/500 cold requests.")
} finally { await db.close() }
