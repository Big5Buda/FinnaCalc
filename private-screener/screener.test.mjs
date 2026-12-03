import assert from "node:assert/strict"
import test from "node:test"
import { alpacaPaperFeed } from "./alpaca.mjs"
import { privateScreenerHandler, verifiedOwner } from "./server.mjs"

const owner = "00000000-0000-0000-0000-000000000001"
const wrong = "00000000-0000-0000-0000-000000000002"
const path = "/api/private-screener"
const token = "Bearer signed.owner.jwt"
const now = Date.parse("2026-12-03T20:00:00Z")
const env = {
    FINNA_SCREENER_OWNER_ID: owner, FINNA_SCREENER_SUPABASE_URL: "https://example.supabase.co",
    FINNA_SCREENER_SUPABASE_ANON_KEY: "fixture-public", FINNA_ALPACA_PAPER_KEY_ID: "fixture-paper",
    FINNA_ALPACA_PAPER_SECRET_KEY: "fixture-secret",
}

function fixture({ user = owner, paperStatus = 200, credentials = env } = {}) {
    const identityCalls = [], marketCalls = []
    const authenticate = verifiedOwner(env, async (url, options) => {
        identityCalls.push([url.href, options])
        return options.headers.Authorization === token ? Response.json({ id: user }) : new Response(null, { status: 401 })
    })
    const feed = alpacaPaperFeed(credentials, async (url, options) => {
        marketCalls.push([url, options])
        if (url.hostname === "paper-api.alpaca.markets") {
            return Response.json([{ symbol: "NVDA", name: "NVIDIA", exchange: "NASDAQ" }], { status: paperStatus })
        }
        switch (url.pathname) {
        case "/v1beta1/screener/stocks/most-actives":
            return Response.json({ most_actives: [{ symbol: "AMZN" }, { symbol: "NVDA" }, { symbol: "VOID" }, { symbol: "BAD /USD" }] })
        case "/v1beta1/screener/stocks/movers":
            return Response.json({ gainers: [{ symbol: "NVDA" }], losers: [{ symbol: "SPY" }] })
        case "/v2/stocks/snapshots":
            return Response.json({ snapshots: { AMZN: snapshot(100, 105, 200), NVDA: snapshot(120, 100, 240),
                SPY: snapshot(99, 100, 210), VOID: { prevDailyBar: { c: 90, t: "2026-12-02T05:00:00Z" } } } })
        case "/v2/stocks/bars":
            return Response.json({ bars: { NVDA: [{ t: "2026-12-02T05:00:00Z", v: 120 }, { t: "2026-12-03T05:00:00Z", v: 240 }] } })
        default: throw new Error("Unexpected network request")
        }
    }, () => now)
    return { request: privateScreenerHandler({ verify: authenticate, feed, clock: () => now }), identityCalls, marketCalls }
}

function snapshot(p, prior, volume) {
    return { latestTrade: { p, t: "2026-12-03T19:50:00Z" }, dailyBar: { t: "2026-12-03T05:00:00Z", v: volume, h: p + 1, l: p - 1 },
        prevDailyBar: { t: "2026-12-02T05:00:00Z", c: prior } }
}

test("only the GET screener path with a verified owner can reach paper assets", async () => {
    const { request, identityCalls, marketCalls } = fixture()
    assert.equal((await request("GET", "/api/screener", token)).status, 404)
    assert.equal((await request("GET", "/api/stock?symbol=NVDA", token)).status, 404)
    assert.equal((await request("POST", path, token)).status, 405)
    assert.equal((await request("GET", path + "?owner=true&provider=alpaca&debug=1")).status, 401)
    assert.equal((await request("GET", path, "Bearer forged.owner.jwt")).status, 403)
    assert.equal(identityCalls.length, 1)
    assert.equal(marketCalls.length, 0)
    assert.equal((await fixture({ user: wrong }).request("GET", path + "?owner=true", token)).status, 403)
    assert.equal((await fixture({ credentials: {} }).request("GET", path, token)).status, 503)
    const nonPaper = fixture({ paperStatus: 403 })
    assert.equal((await nonPaper.request("GET", path, token)).status, 502)
    assert.deepEqual(nonPaper.marketCalls.map(([url]) => url.hostname), ["paper-api.alpaca.markets"])
    assert.throws(() => verifiedOwner({ ...env, FINNA_SCREENER_SUPABASE_URL: "https://wrong.example/" }))
})

test("restored rank and filters produce the exact native row, with private cache reuse", async () => {
    const { request, identityCalls, marketCalls } = fixture()
    const query = "?sort=changePct&dir=desc&limit=1&relVolumeMoreThan=1.5&sector=Technology"
    const [first, same] = await Promise.all([request("GET", path + query, token), request("GET", path + query, token)])
    assert.equal(first.status, 200)
    assert.equal(first.headers.get("cache-control"), "private, no-store")
    assert.equal(first.headers.get("x-finna-market-source"), "alpaca-paper-screener-v1")
    const body = await first.json()
    assert.deepEqual(body, {
        rows: [{ symbol: "NVDA", company: "NVIDIA", exchange: "NASDAQ", price: 120, change: 20, changePct: 20,
            volume: 240, avgVolume: 120, relVolume: 2, dayHigh: 121, dayLow: 119, prevClose: 100 }],
        preset: null, universeSize: 4, asOf: "2026-12-03T19:50:00.000Z", unsupported: ["sector"],
    })
    assert.deepEqual(await same.json(), body)
    assert.equal(marketCalls.length, 5)
    assert.ok(marketCalls.every(([, options]) => options.method === "GET" && options.redirect === "error"))
    assert.ok(marketCalls.every(([url]) => !url.href.includes("fixture-")))
    assert.equal(marketCalls[0][0].pathname, "/v2/assets")
    const historical = marketCalls.find(([url]) => url.pathname === "/v2/stocks/bars")[0]
    assert.equal(historical.searchParams.get("limit"), "100")
    assert.equal(historical.searchParams.get("feed"), "iex")
    const preset = await (await request("GET", path + "?preset=losers", token)).json()
    assert.deepEqual(preset.rows.map(row => row.symbol), ["SPY"])
    assert.equal(preset.rows[0].changePct, -1)
    assert.equal(preset.preset, "losers")
    const nullable = await (await request("GET", path + "?sort=changePct&dir=asc", token)).json()
    assert.equal(nullable.rows.at(-1).symbol, "VOID")
    assert.equal(nullable.rows.at(-1).changePct, null)
    assert.equal(identityCalls.length, 4)
})
