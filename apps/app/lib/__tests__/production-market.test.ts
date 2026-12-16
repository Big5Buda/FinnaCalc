import { createHash } from "node:crypto"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { GET as candles } from "../../app/api/candles/route"
import { GET as dividends } from "../../app/api/dividends/route"
import { GET as history } from "../../app/api/history-batch/route"
import { GET as capabilities } from "../../app/api/market-capabilities/route"
import { GET as verified } from "../../app/api/market-data/v1/[route]/route"
import { GET as marketNews } from "../../app/api/market-news/route"
import { GET as news } from "../../app/api/news/route"
import { GET as overview } from "../../app/api/market-overview/route"
import { GET as stats } from "../../app/api/market-stats/route"
import { GET as screener } from "../../app/api/screener/route"
import { GET as sparklines } from "../../app/api/sparklines/route"
import { GET as search } from "../../app/api/stock-search/route"
import { GET as stock } from "../../app/api/stock/route"
import { GET as movers } from "../../app/api/top-movers/route"
import { GET as warm } from "../../app/api/cron/warm-market/route"
import { displayHistoryRetention, displayPriceRetention, minuteObservation } from "../market-provider/finazon"
import { marketQuota } from "../market-provider/acquisition"
import { SECTOR_UNIVERSE } from "../investing/catalog"

const now = Date.parse("2026-11-17T14:40:00Z")
const ticker = SECTOR_UNIVERSE[0].stocks[0].symbol
const reference = [
    { symbol: ticker, name: "Sample issuer", exchange: "XNAS", assetType: "COMMON_STOCK" },
    { symbol: "VOO", name: "Vanguard S&P 500 ETF", exchange: "ARCX", assetType: "ETF" },
    { symbol: "BRK.B", name: "Berkshire Hathaway", exchange: "XNYS", assetType: "COMMON_STOCK" },
    { symbol: "MSFT", name: "Microsoft", exchange: "XNAS", assetType: "COMMON_STOCK" },
]
const date = (value: string) => Date.parse(value) / 1000
const ohlc = (t: number, c: number) => ({ t, o: c, h: c, l: c, c, v: 88 })
const daily = { data: [ohlc(date("2026-11-13T05:00:00Z"), 99), ohlc(date("2026-11-16T05:00:00Z"), 100)] }
const minute = { data: [
    ohlc(date("2026-11-16T20:59:00Z"), 100),
    ohlc(date("2026-11-17T14:30:00Z"), 101),
    ohlc(date("2026-11-17T14:31:00Z"), 105),
] }
const intraday = { data: [
    ...[40, 45, 50, 55].map((m, i) => ohlc(date(`2026-11-16T20:${m}:00Z`), 97 + i)),
    ohlc(date("2026-11-17T14:30:00Z"), 101),
    ohlc(date("2026-11-17T14:35:00Z"), 105),
] }
const snapshot = { lt: { p: "105", tm: now - 2000 }, p1d: { c: "100" },
    "1d": { o: "101", h: "106", l: "100", v: "123" }, "52w": { h: "120", l: "50" } }

const cache = new Map<string, unknown>()
function cacheKey(endpoint: string, params: URLSearchParams) {
    params.sort()
    return createHash("sha256").update("finazon:us_stocks_essential:v2.1:" + endpoint + ":" + params).digest("hex")
}
function seedSnapshot(symbol: string) {
    cache.set(cacheKey("ticker_snapshot", new URLSearchParams({ ticker: symbol })), {
        data: snapshot, fetchedAt: now / 1000 - 3, expiresAt: now / 1000 + 55,
    })
}
const sends: URL[] = []
let denyDatabase = false
const limited = new Set<string>()
const timeouts = new Set<string>()
let enforceRollingBudget = false
const claims: number[] = []
let secIssuerFixture = false
function request(path: string, headers: Record<string, string> = {}) {
    return new NextRequest("https://app.fixture.test" + path, { headers })
}

beforeAll(() => {
    vi.setSystemTime(now)
    vi.stubEnv("FINAZON_API_KEY", "fixture")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.fixture.test")
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture")
    vi.stubEnv("CRON_SECRET", "fixture-cron")
    seedSnapshot(ticker)
    seedSnapshot("VOO")
    vi.stubGlobal("fetch", async (input: string | URL | Request, options?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.hostname === "db.fixture.test") {
            if (denyDatabase) return Response.json({ error: "migration missing" }, { status: 404 })
            const data = JSON.parse(String(options?.body ?? "{}"))
            const action = url.pathname.split("/").at(-1)
            if (action === "market_reference") {
                const rows = data.p_search ? reference.filter(row => row.symbol.includes(data.p_search.toUpperCase())
                    || row.name.toLowerCase().includes(data.p_search.toLowerCase()))
                    : reference.filter(row => data.p_symbols.includes(row.symbol))
                return Response.json(rows)
            }
            if (action === "market_read") {
                return Response.json(Object.fromEntries(data.p_keys.flatMap((key: string) => cache.has(key) ? [[key, cache.get(key)]] : [])))
            }
            if (action === "market_acquire") {
                const value = cache.get(data.p_key) as { expiresAt: number } | undefined
                const fresh = value && value.expiresAt > Date.now() / 1000
                if (!fresh && enforceRollingBudget && data.p_endpoint === "time_series") {
                    if (claims.filter(time => time > Date.now() - 60_000).length >= data.p_limit) {
                        return Response.json({ status: value ? "stale" : "limited", value })
                    }
                    claims.push(Date.now())
                }
                return Response.json(fresh ? { status: "hit", value }
                    : limited.has(data.p_endpoint) ? { status: value ? "stale" : "limited", value }
                    : { status: "claimed", value })
            }
            if (action === "market_finish") {
                if (data.p_value) cache.set(data.p_key, data.p_value)
                return Response.json(true)
            }
            if (action === "market_reference_ingest") return Response.json(data.p_rows.length)
        }
        if (url.hostname === "api.finazon.io") {
            sends.push(url)
            if (timeouts.has(url.searchParams.get("ticker") ?? "")) throw new TypeError("Fixture upstream timeout")
            if (url.pathname.endsWith("time_series")) {
                const interval = url.searchParams.get("interval")
                return Response.json(interval === "1m" ? minute : interval === "5m" ? intraday : daily)
            }
            if (url.pathname.endsWith("/price")) return Response.json({ p: 105 })
            if (url.pathname.endsWith("ticker_snapshot")) return Response.json(snapshot)
            if (url.pathname.endsWith("tickers")) return Response.json({ data: [
                { ticker, currency: "USD", mic: "XNAS", asset_type: "COMMON_STOCK", security: "Sample issuer" },
            ] })
        }
        if (url.hostname.endsWith("sec.gov")) {
            if (secIssuerFixture && url.pathname === "/files/company_tickers.json") {
                return Response.json({ "0": { cik_str: 789019, ticker: "MSFT", title: "Microsoft" } })
            }
            if (secIssuerFixture && url.pathname.endsWith("/CIK0000789019.json")) {
                const year = { start: "2025-07-01", end: "2026-06-30", filed: "2026-07-31", form: "10-K" }
                return Response.json({ facts: { "us-gaap": {
                    Revenues: { units: { USD: [{ ...year, val: 200 }] } },
                    NetIncomeLoss: { units: { USD: [{ ...year, val: 50 }] } },
                    EarningsPerShareDiluted: { units: { "USD/shares": [{ ...year, val: 10 }] } },
                    CommonStockDividendsPerShareCashPaid: { units: { "USD/shares": [{ ...year, val: 2 }] } },
                }, dei: { EntityCommonStockSharesOutstanding: { units: {
                    shares: [{ end: "2026-10-31", val: 7_000_000_000 }],
                } } } } })
            }
            return Response.json({})
        }
        if (url.hostname.includes("news") || url.pathname.includes("rss") || url.hostname === "feeds.npr.org") {
            return new Response('<?xml version="1.0"?><rss><channel><item><title>Fixture headline</title><link>https://publisher.test/story</link></item></channel></rss>')
        }
        throw new Error("Unexpected outbound provider: " + url.hostname)
    })
})

afterAll(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

describe("production market route composition", () => {
    test("finds a directory-listed stock before it has a quote, without vendor calls", async () => {
        const response = await search(request("/api/stock-search?keywords=Microsoft"))
        expect(response.status).toBe(200)
        expect(await response.json()).toContainEqual(expect.objectContaining({ "1. symbol": "MSFT" }))
        expect(sends).toHaveLength(0)
    })

    test("opening Watchlist quotes spends zero vendor history requests and keeps display prices out of valuation", async () => {
        const before = sends.length
        const display = await stats(request("/api/market-stats?symbols=AMZN,AMD,GOOGL&schemaVersion=1&displayPrices=1"))
        const body = await display.json()
        expect(body.stats).toHaveLength(3)
        expect(body.metadataBySymbol.AMZN).toMatchObject({ source: "Finazon price", asOf: null, price: 105, changePct: null })
        const requests = sends.splice(before)
        expect(requests).toHaveLength(3)
        expect(requests.every(url => url.pathname.endsWith("/price") && !url.searchParams.has("symbols")
            && !url.searchParams.get("ticker")?.includes(","))).toBe(true)
        const oldClient = await sparklines(request("/api/sparklines?symbols=AMZN,AMD,GOOGL"))
        expect(await oldClient.json()).toEqual({ sparklines: {} })
        expect(sends).toHaveLength(before)
        const repeat = await stats(request("/api/market-stats?symbols=AMZN,AMD,GOOGL&schemaVersion=1&displayPrices=1"))
        expect(await repeat.json()).toMatchObject({ stats: body.stats })
        expect(sends).toHaveLength(before)
        const valued = await stats(request("/api/market-stats?symbols=AMZN&schemaVersion=1"))
        expect((await valued.json()).metadataBySymbol.AMZN?.source).not.toBe("Finazon price")
        sends.splice(before)
    })

    test("normalizes the verified Berkshire alias only at the provider boundary", async () => {
        const before = sends.length
        const dashed = await stats(request("/api/market-stats?symbols=BRK-B&schemaVersion=1&displayPrices=1"))
        expect(await dashed.json()).toMatchObject({ stats: [{ symbol: "BRK-B", price: 105 }] })
        const dotted = await stats(request("/api/market-stats?symbols=BRK.B&schemaVersion=1&displayPrices=1"))
        expect(await dotted.json()).toMatchObject({ stats: [{ symbol: "BRK.B", price: 105 }] })
        const requests = sends.splice(before)
        expect(requests).toHaveLength(1)
        expect(requests[0].searchParams.get("ticker")).toBe("BRK.B")
    })

    test("cold Market Overview sparklines acquire once and share daily history across windows", async () => {
        const before = sends.length
        const cold = await sparklines(request("/api/sparklines?symbols=SPY"))
        expect(await cold.json()).toEqual({ sparklines: { SPY: [99, 100] } })
        expect(sends).toHaveLength(before + 1)
        await candles(request("/api/candles?range=1M&symbol=SPY"))
        await candles(request("/api/candles?range=1Y&symbol=SPY"))
        const warm = await sparklines(request("/api/sparklines?symbols=SPY"))
        expect(await warm.json()).toEqual({ sparklines: { SPY: [99, 100] } })
        expect(sends.splice(before)).toHaveLength(1)
    })

    test("coalesces simultaneous cold day and week charts while low-priority requests leave capacity", async () => {
        const saved = new Map(cache)
        const before = sends.length
        cache.clear()
        claims.length = 0
        enforceRollingBudget = true
        try {
            const [overview, day, week] = await Promise.all([
                sparklines(request("/api/sparklines?symbols=SPY,QQQ,IWM,DIA")),
                history(request("/api/history-batch?range=1D&symbols=AMZN")),
                history(request("/api/history-batch?range=1W&symbols=AMZN")),
            ]).then(rows => Promise.all(rows.map(row => row.json())))
            expect(Object.keys(overview.sparklines).length).toBeGreaterThan(0)
            expect(Object.keys(overview.sparklines).length).toBeLessThanOrEqual(2)
            expect(day.results.AMZN).toMatchObject({
                session: "2026-11-16", currentSession: { session: "2026-11-17", points: [{ c: 101 }, { c: 105 }] },
            })
            expect(week.results.AMZN.points).toMatchObject([{ c: 100 }, { c: 105 }])
            const chartReqs = sends.slice(before).filter(url => url.searchParams.get("ticker") === "AMZN")
            expect(chartReqs.map(url => url.searchParams.get("interval"))).toEqual(["5m"])
            expect(claims.length).toBeLessThanOrEqual(3)
            const display = await (await stats(request("/api/market-stats?symbols=AMZN&schemaVersion=1&displayPrices=1"))).json()
            expect(display.metadataBySymbol.AMZN).toMatchObject({ source: "Finazon chart-close", price: 105, changePct: 5 })
            const strict = await (await stats(request("/api/market-stats?symbols=AMZN&schemaVersion=1"))).json()
            expect(strict.metadataBySymbol.AMZN?.source).not.toBe("Finazon chart-close")
            vi.setSystemTime(now + 62_000)
            const next = await (await sparklines(request("/api/sparklines?symbols=SPY,QQQ,IWM,DIA"))).json()
            expect(Object.keys(next.sparklines).length).toBeGreaterThan(Object.keys(overview.sparklines).length)
        } finally {
            enforceRollingBudget = false
            vi.setSystemTime(now)
            cache.clear()
            for (const [key, value] of saved) cache.set(key, value)
            sends.splice(before)
        }
    })

    test("keeps the overview available before the ranking cache has usable quotes", async () => {
        const original = new Map(cache)
        cache.clear()
        try {
            const response = await overview(request("/api/market-overview"))
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual({
                stocks: [], mostActive: [], gainers: [], losers: [], sectorSummary: [], timestamp: 0,
            })
            expect(sends).toHaveLength(0)
        } finally {
            original.forEach((value, key) => cache.set(key, value))
        }
    })

    test("returns SEC denominators and margins even with a cold and exhausted quote budget", async () => {
        const before = sends.length
        secIssuerFixture = true
        for (const endpoint of ["price", "ticker_snapshot", "time_series"]) limited.add(endpoint)
        try {
            const profile = await stock(request("/api/stock?profile=1&symbol=MSFT"))
            expect(profile.status).toBe(200)
            expect(await profile.json()).toMatchObject({
                quote: { "05. price": "N/A" },
                overview: { MarketCapitalization: "0", PERatio: "N/A" },
                stats: { epsTTM: 10, netMargin: 25, dividendsPerShareTTM: 2, sharesOutstanding: 7000 },
            })
            expect(sends).toHaveLength(before)
        } finally {
            secIssuerFixture = false
            limited.clear()
        }
    })

    test("lists sector members with optional quotes without manufacturing OHLC or ranks", async () => {
        const original = new Map(cache)
        const sector = SECTOR_UNIVERSE[0]
        cache.clear()
        const priceOnly = { lt: snapshot.lt }
        sector.stocks.forEach(({ symbol }) => {
            cache.set(cacheKey("ticker_snapshot", new URLSearchParams({ ticker: symbol })), {
                data: priceOnly, fetchedAt: now / 1000 - 3, expiresAt: now / 1000 + 55,
            })
        })
        try {
            const response = await overview(request("/api/market-overview?sector=" + sector.id))
            expect(response.status).toBe(200)
            const body = await response.json()
            expect(body.constituents).toHaveLength(sector.stocks.length)
            expect(body.constituents[0]).toMatchObject({ symbol: ticker, price: 105 })
            expect(body).toMatchObject({ stocks: [], mostActive: [], gainers: [], losers: [], sectorSummary: [] })
            expect(sends).toHaveLength(0)
        } finally {
            cache.clear()
            original.forEach((value, key) => cache.set(key, value))
        }
    })

    test("declares Finazon and handles legacy/modern portfolio, ETF and watchlist quotes", async () => {
        expect(await (await capabilities()).json()).toMatchObject({ provider: "finazon", quotes: true, history: true })
        const legacy = await stats(request("/api/market-stats?symbols=VOO&names=0"))
        expect(await legacy.json()).toEqual({ stats: [{ symbol: "VOO", name: null, price: 105, change: 5, changePct: 5 }] })
        const modern = await stats(request("/api/market-stats?symbols=VOO,MSFT,BTCUSD&schemaVersion=1"))
        const body = await modern.json()
        expect(body.stats).toHaveLength(2)
        expect(body.metadataBySymbol.VOO).toMatchObject({ source: "Finazon snapshot", asOf: now / 1000 - 2 })
        expect(body.metadataBySymbol.MSFT).toMatchObject({ source: "Finazon regular-close", price: 105, change: 5 })
        expect(body.unavailable.BTCUSD.status).toBe("unsupported")
        expect(sends.filter(url => url.pathname.endsWith("ticker_snapshot"))).toHaveLength(0)
        expect(sends.filter(url => url.pathname.endsWith("time_series"))).toHaveLength(1)
        await stats(request("/api/market-stats?symbols=VOO,MSFT&schemaVersion=1"))
        expect(sends).toHaveLength(1)
    })

    test("attests the versioned Finazon paths and never dispatches arbitrary routes", async () => {
        const caps = await capabilities()
        expect(caps.headers.get("x-finna-market-source")).toBe("finazon-v1")
        expect(caps.headers.get("cache-control")).toBe("no-store")
        expect(await caps.json()).toMatchObject({ provider: "finazon", marketSourceVersion: 1, available: true })
        const quote = await verified(request("/api/market-data/v1/stock?symbol=VOO&provider=schwab",
            { "X-Finna-Market-Source": "schwab-v1", Authorization: "Bearer ordinary-user" }),
            { params: Promise.resolve({ route: "stock" }) })
        expect(quote.headers.get("x-finna-market-source")).toBe("finazon-v1")
        expect(await quote.json()).toMatchObject({ quote: { "05. price": "105" } })
        const noNewsFallback = await verified(request("/api/market-data/v1/market-news"),
            { params: Promise.resolve({ route: "market-news" }) })
        expect(noNewsFallback.headers.get("x-finna-market-source")).toBe("finazon-v1")
        const denied = await verified(request("/api/market-data/v1/unknown-provider"),
            { params: Promise.resolve({ route: "unknown-provider" }) })
        expect(denied.status).toBe(404)
        expect(sends.every(url => url.hostname === "api.finazon.io")).toBe(true)
    })

    test("keeps the stock DTO, admitted search and scoped overview with honest absent rankings", async () => {
        const response = await stock(request("/api/stock?symbol=" + ticker))
        expect(await response.json()).toMatchObject({ quote: { "05. price": "105" }, stats: { high52: 120, low52: 50 },
            marketData: { asOf: new Date(now - 2000).toISOString(), isStale: false } })
        const found = await search(request("/api/stock-search?keywords=VOO"))
        expect((await found.json())[0]).toMatchObject({ "1. symbol": "VOO", "4. region": "United States" })
        const data = await overview(request("/api/market-overview?sector=" + SECTOR_UNIVERSE[0].id))
        const sector = await data.json()
        expect(sector).toMatchObject({ mostActive: [], gainers: [], losers: [] })
        expect(sector.stocks).toContainEqual(expect.objectContaining({ symbol: ticker, volume: 123 }))
    })

    test("uses Finazon for candles, batched history and sparklines and ignores provider injection", async () => {
        const series = await candles(request("/api/candles?range=1M&symbol=VOO&provider=schwab", { "X-Market-Provider": "schwab" }))
        expect(await series.json()).toMatchObject({ symbol: "VOO", range: "1M", points: [{ c: 99 }, { c: 100 }] })
        const response = await history(request("/api/history-batch?range=1M&symbols=VOO,BTCUSD"))
        const wire = await response.json()
        expect(wire.results.VOO).toMatchObject({ complete: true, source: "Finazon", points: [{ c: 99 }, { c: 100 }] })
        expect(wire.unavailable.BTCUSD.status).toBe("unsupported")
        expect(await (await sparklines(request("/api/sparklines?symbols=VOO"))).json()).toMatchObject({ sparklines: { VOO: [99, 100] } })
        expect(sends.every(url => url.hostname === "api.finazon.io")).toBe(true)
        expect(sends.every(url => url.searchParams.get("apikey") === null)).toBe(true)
        expect(sends.filter(url => url.searchParams.get("interval") === "1d")
            .every(url => url.searchParams.get("adjust") === "splits")).toBe(true)
    })

    test("unsupported rankings, external dividends and crypto history use unavailable states", async () => {
        const before = sends.length
        expect((await movers()).status).toBe(503)
        expect((await screener(request("/api/screener?preset=gainers"))).status).toBe(503)
        expect((await dividends(request("/api/dividends?symbols=VOO"))).status).toBe(503)
        expect((await candles(request("/api/candles?range=1M&symbol=BTCUSD"))).status).toBe(503)
        expect((await candles(request("/api/candles?range=1M&symbol=UNKNOWN"))).status).toBe(503)
        expect(sends).toHaveLength(before)
        expect((await news(request("/api/news?symbol=VOO"))).status).toBe(200)
        expect((await marketNews()).status).toBe(200)
    })

    test("protects catalog ingestion and fails closed if the shared migration is unavailable", async () => {
        const before = sends.length
        expect((await warm(request("/api/cron/warm-market?page=0", { Authorization: "Bearer ordinary-user" }))).status).toBe(401)
        expect(await (await warm(request("/api/cron/warm-market?page=0", { Authorization: "Bearer fixture-cron" }))).json())
            .toEqual({ written: 1, nextPage: 1 })
        const afterWarm = sends.length
        expect(afterWarm).toBe(before + 1)
        denyDatabase = true
        try {
            expect((await stats(request("/api/market-stats?symbols=VOO"))).status).toBe(503)
            expect((await candles(request("/api/candles?symbol=VOO"))).status).toBe(503)
            expect(sends).toHaveLength(afterWarm)
        } finally { denyDatabase = false }
    })

    test("dated minute bars never infer previous close from an early or missing session", () => {
        expect(minuteObservation(minute, now)?.previousClose).toBe(100)
        expect(minuteObservation({ data: minute.data.slice(1) }, now)?.previousClose).toBeNull()
        expect(minuteObservation({ data: [ohlc(date("2026-11-16T17:59:00Z"), 110), ...minute.data.slice(1)] }, now)?.previousClose).toBeNull()
    })

    test("renders catalog metadata under an outage and prices IWM without the temporary directory", async () => {
        const before = sends.length
        denyDatabase = true
        try {
            const sector = SECTOR_UNIVERSE[0]
            const body = await (await overview(request(`/api/market-overview?metadataOnly=1&sector=${sector.id}`))).json()
            expect(body.constituents).toHaveLength(sector.stocks.length)
            expect(body.constituents.every((row: { price: number | null }) => row.price === null)).toBe(true)
            expect(sends).toHaveLength(before)
        } finally { denyDatabase = false }

        const profile = await (await stock(request("/api/stock?profile=1&symbol=IWM"))).json()
        expect(profile).toMatchObject({ quote: { "01. symbol": "IWM", "05. price": "N/A" } })
        expect(sends).toHaveLength(before)
        const body = await (await history(request("/api/history-batch?range=1M&symbols=IWM,FICTITIOUS"))).json()
        expect(body.results.IWM).toMatchObject({ complete: true, source: "Finazon" })
        expect(body.unavailable.FICTITIOUS.status).toBe("unsupported")
        expect(sends.slice(before).map(url => url.searchParams.get("ticker"))).toEqual(["IWM"])
    })

    test("partially serves Watchlist prices and bounds stale data to display requests", async () => {
        const cachedAt = now / 1000 - 1850
        const key = cacheKey("price", new URLSearchParams({ ticker: "IWM" }))
        cache.set(key, { data: { p: 111 }, fetchedAt: cachedAt, expiresAt: cachedAt + 1800 })
        limited.add("price")
        try {
            const body = await (await stats(request(`/api/market-stats?schemaVersion=1&displayPrices=1&symbols=IWM,GLD,${ticker}`))).json()
            expect(body.stats).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: "IWM", price: 111, changePct: null }),
                expect.objectContaining({ symbol: ticker, price: 105 })]))
            expect(body.metadataBySymbol.IWM).toMatchObject({ status: "stale", source: "Finazon price", asOf: null,
                fetchedAt: cachedAt, expiresAt: cachedAt + 1800, staleUntil: cachedAt + displayPriceRetention })
            expect(body.unavailable.GLD.status).toBe("unavailable")
            const strict = await (await stats(request("/api/market-stats?schemaVersion=1&symbols=IWM"))).json()
            expect(strict.metadataBySymbol.IWM?.source).not.toBe("Finazon price")
            vi.setSystemTime((cachedAt + displayPriceRetention) * 1000)
            const expired = await (await stats(request("/api/market-stats?schemaVersion=1&displayPrices=1&symbols=IWM"))).json()
            expect(expired.stats).toEqual([])
        } finally {
            vi.setSystemTime(now)
            limited.delete("price")
            cache.delete(key)
        }
    })

    test("keeps cached charts if another symbol times out and splits stale display from analytics", async () => {
        const canonical = new URLSearchParams({ ticker: "IWM", interval: "1d", order: "desc", prepost: "false",
            adjust: "splits", page_size: "400", page: "0" })
        const key = cacheKey("time_series", canonical)
        const fresh = cache.get(key)
        const fetchedAt = now / 1000 - 3600
        cache.set(key, { data: daily, fetchedAt, expiresAt: fetchedAt + 1800 })
        timeouts.add("GLD")
        limited.add("time_series")
        try {
            const strict = await (await history(request("/api/history-batch?range=1M&symbols=VOO,IWM,GLD"))).json()
            expect(strict.results.VOO.points).toHaveLength(2)
            expect(strict.unavailable.IWM.status).toBe("unavailable")
            limited.delete("time_series")
            const display = await (await history(request("/api/history-batch?range=1Y&displayHistory=1&symbols=VOO,IWM,GLD"))).json()
            expect(display.results.VOO.points).toHaveLength(2)
            expect(display.results.IWM.points).toHaveLength(2)
            expect(display.unavailable.GLD.status).toBe("unavailable")
            cache.set(key, { data: daily, fetchedAt, expiresAt: fetchedAt + 1800 })
            limited.add("time_series")
            const stale = await (await history(request("/api/history-batch?range=1M&displayHistory=1&symbols=IWM"))).json()
            expect(stale.results.IWM).toMatchObject({ expiresAt: fetchedAt + 1800, staleUntil: fetchedAt + displayHistoryRetention })
        } finally {
            timeouts.delete("GLD")
            limited.delete("time_series")
            cache.set(key, fresh)
        }
    })

    test("keeps default quotas, clamps explicit opt-ins and retains a separate global limit", () => {
        expect(marketQuota("price", {})).toEqual({ rpm: 8, total: 24 })
        expect(marketQuota("time_series", {})).toEqual({ rpm: 4, total: 24 })
        expect(marketQuota("price", { FINAZON_RPM_PRICE: "50" })).toEqual({ rpm: 50, total: 24 })
        expect(marketQuota("time_series", { FINAZON_RPM_TIME_SERIES: "200", FINAZON_RPM_TOTAL: "87" })).toEqual({ rpm: 20, total: 87 })
        expect(marketQuota("price", { FINAZON_RPM_PRICE: "999", FINAZON_RPM_TOTAL: "100" })).toEqual({ rpm: 50, total: 87 })
        expect(marketQuota("price", { FINAZON_RPM_PRICE: "0", FINAZON_RPM_TOTAL: "-1" })).toEqual({ rpm: 0, total: 24 })
    })
})
