import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarketUnavailable } from "../market-provider/acquisition"
import {
    easternInstant, marketRankingsCached, massiveRankingsConfig, rankingPlan, rankObservations,
} from "../market-provider/massive-rankings"

const durable = vi.hoisted(() => new Map<string, unknown>())
vi.mock("next/cache", () => ({
    unstable_cache: (load: () => Promise<unknown>, key: string[]) => async () => {
        const cacheKey = load.toString() + JSON.stringify(key)
        if (durable.has(cacheKey)) return durable.get(cacheKey)
        const value = await load()
        durable.set(cacheKey, value)
        return value
    },
}))
vi.mock("../investing/names", () => ({
    companyNames: async (symbols: string[]) => Object.fromEntries(symbols.filter(s => s === "AAA").map(s => [s, "Alpha Corp."])),
}))

const ENV = { MASSIVE_MARKET_RANKINGS_ENABLED: "true", MASSIVE_API_KEY: "test-key", MASSIVE_DELAY_MINUTES: "15" }
const at = (iso: string) => Date.parse(iso)
const fillers = Array.from({ length: 1000 }, (_, i) => `F${String(i).padStart(4, "0")}`)
const NAMED = ["AAA", "BBB", "CCC", "DDD", "EEE", "GGG", "HHH", "III", "JJJ", "KKK", "LLL"]

type Day = { c: unknown; v?: unknown }
type Feed = {
    snapshot?: Record<string, Day & { updated?: number }>
    snapshotUpdated?: number
    grouped?: Record<string, Record<string, Day & { t?: number }>> // key "YYYY-MM-DD:adjusted"
    snapshotExtra?: (tickers: Record<string, unknown>[]) => Record<string, unknown>
    groupedExtra?: (rows: Record<string, unknown>[]) => Record<string, unknown>
    fail?: (path: string) => Response | null
    pages?: { cs1?: Record<string, unknown> }
    referenceDate?: string
}

function reference(path: URL, feed: Feed): unknown {
    const row = (ticker: string, type = "CS", name: string | null = `${ticker} Inc.`) =>
        ({ ticker, name, market: "stocks", type, active: true })
    if (path.searchParams.get("cursor") === "p2")
        return { status: "OK", results: [...fillers.slice(600).map(t => row(t)), ...NAMED.map(t => row(t, "CS", t === "HHH" ? null : `${t} Inc.`))] }
    expect(path.searchParams.get("cursor") ?? path.searchParams.get("date")).toBe(path.searchParams.get("cursor") ? "p2" : feed.referenceDate ?? path.searchParams.get("date"))
    if (path.searchParams.get("type") === "ADRC") return { status: "OK", results: [row("ADR1", "ADRC")] }
    return feed.pages?.cs1 ?? {
        status: "OK",
        results: [...fillers.slice(0, 600).map(t => row(t)), row("SPY", "ETF", "SPDR S&P 500 ETF Trust")],
        next_url: "https://api.massive.com/v3/reference/tickers?cursor=p2",
    }
}

function fakeFetch(feed: Feed, calls: string[] = []) {
    return async (url: URL, init: RequestInit) => {
        expect(url.origin).toBe("https://api.massive.com")
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key")
        const path = url.pathname + url.search
        calls.push(path)
        const failed = feed.fail?.(path)
        if (failed) return failed
        let body: unknown
        if (url.pathname === "/v3/reference/tickers") body = reference(url, feed)
        else if (url.pathname === "/v2/snapshot/locale/us/markets/stocks/tickers") {
            expect(url.searchParams.get("include_otc")).toBe("false")
            const tickers = Object.entries(feed.snapshot ?? {}).map(([ticker, { c, v, updated }]) => ({
                ticker, todaysChangePerc: 999, updated: updated ?? feed.snapshotUpdated,
                day: { o: c, h: c, l: c, c, v, vw: c }, prevDay: { c: 1, v: 1 },
            }))
            body = { status: "DELAYED", count: tickers.length, tickers, ...feed.snapshotExtra?.(tickers) }
        } else if (url.pathname.startsWith("/v2/aggs/grouped/locale/us/market/stocks/")) {
            expect(url.searchParams.get("include_otc")).toBe("false")
            const day = url.pathname.split("/").pop()!
            const adjusted = url.searchParams.get("adjusted") === "true"
            const rows = feed.grouped?.[`${day}:${adjusted}`]
            const results = rows ? Object.entries(rows).map(([T, { c, v, t }]) => ({ T, c, o: c, h: c, l: c, v: v ?? 100, t: t ?? easternInstant(day, 0) })) : []
            body = {
                status: "OK", adjusted, queryCount: 1, resultsCount: results.length,
                ...(rows ? { results } : {}), ...feed.groupedExtra?.(results),
            }
        } else throw new Error(`Unexpected path ${path}`)
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
    }
}

const base = (c = 10, v = 100) => Object.fromEntries([...fillers, "ADR1"].map(t => [t, { c, v }]))
const priorBars = (extra: Record<string, Day> = {}) => ({
    ...base(), AAA: { c: 10 }, BBB: { c: 10 }, CCC: { c: 10 }, EEE: { c: 10 }, GGG: { c: 10 }, KKK: { c: 10 },
    III: { c: 10 }, JJJ: { c: 10 }, LLL: { c: 10 }, ...extra,
})

/** Monday 2026-12-07 11:00 ET, 15-minute delayed tape at 10:45. */
const INTRADAY = at("2026-12-07T16:00:00Z")
function intradayFeed(now = INTRADAY): Feed {
    const fresh = (now - 15 * 60_000) * 1e6
    return {
        snapshotUpdated: fresh,
        snapshot: {
            ...base(),
            AAA: { c: 12, v: 5_000_000 }, BBB: { c: 9, v: 5_000_000 }, CCC: { c: 10.5, v: 9_000_000.5 },
            DDD: { c: 51, v: 3_000_000 }, // 2-for-1 split executed today
            EEE: { c: 8, v: 1_000 }, GGG: { c: 12, v: 2_000 }, KKK: { c: 8, v: 3_000 },
            HHH: { c: 30, v: 20_000_000 }, // no prior bar: volume ranks, change unknown
            III: { c: 0, v: 0 }, // not yet traded: zero day bar
            JJJ: { c: "x", v: 50_000_000 }, // malformed row
            LLL: { c: 20, v: 60_000_000, updated: at("2026-12-07T14:00:00Z") * 1e6 }, // pre-open timestamp
            SPY: { c: 600, v: 99_000_000 }, // ETF: not a listed common stock
            ZZZZ: { c: 5, v: 98_000_000 }, // unknown to the reference universe
        },
        grouped: {
            "2026-12-04:true": priorBars({ DDD: { c: 50 } }),
            "2026-12-04:false": priorBars({ DDD: { c: 100 } }),
        },
    }
}

/** Saturday 2026-12-05: Friday 12-04 against Thursday 12-03, from daily bars. */
const WEEKEND = at("2026-12-05T17:00:00Z")
function closedFeed(): Feed {
    return {
        grouped: {
            "2026-12-03:true": priorBars({ DDD: { c: 50 } }),
            "2026-12-04:true": {
                ...base(), AAA: { c: 11, v: 7_000_000 }, BBB: { c: 9.5, v: 7_000_000 }, EEE: { c: 7, v: 500 },
                DDD: { c: 51, v: 2_000_000 }, // a later split rescaled adjusted volume
                HHH: { c: 30, v: 1 },
            },
            "2026-12-04:false": {
                ...base(), AAA: { c: 11, v: 7_000_000 }, BBB: { c: 9.5, v: 7_000_000 }, EEE: { c: 7, v: 500 },
                DDD: { c: 102, v: 1_000_000 }, HHH: { c: 30, v: 8_000_000.25 },
            },
        },
    }
}

const run = (feed: Feed, now: number, env: Record<string, string> = ENV, calls?: string[]) =>
    marketRankingsCached(env, now, fakeFetch(feed, calls))
const symbols = (rows: { symbol: string }[]) => rows.map(r => r.symbol)

beforeEach(() => durable.clear())
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe("market rankings session plan", () => {
    it("ranks the delayed regular session, the post-close window and final daily bars", () => {
        expect(rankingPlan(INTRADAY, 15)).toEqual({ source: "snapshot", session: "intraday", sessionDate: "2026-12-07", prior: "2026-12-04" })
        // 09:40 ET on a 15-minute tape is still 09:25: yesterday stays the answer.
        expect(rankingPlan(at("2026-12-07T14:40:00Z"), 15)).toEqual({ source: "grouped", session: "closed", sessionDate: "2026-12-04", prior: "2026-12-03" })
        expect(rankingPlan(at("2026-12-07T14:40:00Z"), 0).source).toBe("snapshot")
        // 16:10 ET delayed 15: the tape has not reached the close yet.
        expect(rankingPlan(at("2026-12-07T21:10:00Z"), 15).session).toBe("intraday")
        expect(rankingPlan(at("2026-12-07T21:30:00Z"), 15)).toEqual({ source: "snapshot", session: "closed", sessionDate: "2026-12-07", prior: "2026-12-04" })
        // Daily volume accrues through 20:00 ET; the bar is read as final at 20:35.
        expect(rankingPlan(at("2026-12-08T01:30:00Z"), 15).source).toBe("snapshot")
        expect(rankingPlan(at("2026-12-08T01:40:00Z"), 15)).toEqual({ source: "grouped", session: "closed", sessionDate: "2026-12-07", prior: "2026-12-04" })
        expect(rankingPlan(WEEKEND, 15)).toEqual({ source: "grouped", session: "closed", sessionDate: "2026-12-04", prior: "2026-12-03" })
    })

    it("respects holidays, early closes and the calendar's coverage", () => {
        expect(rankingPlan(at("2026-12-25T15:00:00Z"), 15)).toEqual({ source: "grouped", session: "closed", sessionDate: "2026-12-24", prior: "2026-12-23" })
        expect(rankingPlan(at("2026-11-27T18:30:00Z"), 15).session).toBe("closed") // 13:00 early close
        expect(rankingPlan(at("2026-11-27T17:30:00Z"), 15).session).toBe("intraday")
        expect(() => rankingPlan(at("2029-01-03T16:00:00Z"), 15)).toThrow(MarketUnavailable)
    })

    it("is gated off by default and validates delay configuration", () => {
        expect(() => massiveRankingsConfig({})).toThrow(expect.objectContaining({ reason: "unsupported" }))
        expect(() => massiveRankingsConfig({ ...ENV, MASSIVE_MARKET_RANKINGS_ENABLED: "1" })).toThrow(expect.objectContaining({ reason: "unsupported" }))
        expect(() => massiveRankingsConfig({ ...ENV, MASSIVE_API_KEY: " " })).toThrow(expect.objectContaining({ reason: "configuration" }))
        expect(() => massiveRankingsConfig({ ...ENV, MASSIVE_DELAY_MINUTES: "45" })).toThrow(expect.objectContaining({ reason: "configuration" }))
        expect(() => massiveRankingsConfig({ ...ENV, MASSIVE_DELAY_MINUTES: "-1" })).toThrow(expect.objectContaining({ reason: "configuration" }))
        expect(massiveRankingsConfig({ ...ENV, MASSIVE_DELAY_MINUTES: "" }).delayMinutes).toBe(15)
        expect(massiveRankingsConfig({ ...ENV, MASSIVE_DELAY_MINUTES: "0" }).delayMinutes).toBe(0)
    })
})

describe("market rankings ordering", () => {
    it("orders by volume and signed change with an ASCII ticker tiebreak", () => {
        const ranked = rankObservations([
            { symbol: "b", volume: 5, changePct: 1 }, { symbol: "B", volume: 5, changePct: 1 },
            { symbol: "A", volume: 5, changePct: -1 }, { symbol: "C", volume: null, changePct: 0 },
            { symbol: "D", volume: 0.5, changePct: null }, { symbol: "E", volume: -3, changePct: -1 },
        ])
        expect(symbols(ranked.mostActive)).toEqual(["A", "B", "b"])
        expect(symbols(ranked.gainers)).toEqual(["B", "b"])
        expect(symbols(ranked.losers)).toEqual(["A", "E"])
    })
})

describe("GET /api/market-rankings data", () => {
    it("ranks the delayed intraday tape from day.c against the adjusted prior close", async () => {
        const result = await run(intradayFeed(), INTRADAY)
        expect(result).toMatchObject({ sessionDate: "2026-12-07", session: "intraday", delayMinutes: 15 })
        expect(result.asOf).toBe("2026-12-07T15:45:00.000Z")
        expect(result.mostActive).toEqual([
            { symbol: "HHH", name: null, volume: 20_000_000, changePct: null },
            { symbol: "CCC", name: "CCC Inc.", volume: 9_000_000.5, changePct: expect.closeTo(5, 9) },
            { symbol: "AAA", name: "Alpha Corp.", volume: 5_000_000, changePct: expect.closeTo(20, 9) },
        ])
        expect(symbols(result.gainers)).toEqual(["AAA", "GGG", "CCC"])
        expect(symbols(result.losers)).toEqual(["EEE", "KKK", "BBB"])
        expect(result.losers[2].changePct).toBeCloseTo(-10, 9)
        for (const list of [result.mostActive, result.gainers, result.losers])
            expect(symbols(list)).not.toEqual(expect.arrayContaining(["SPY", "ZZZZ", "JJJ", "LLL", "III"]))
    })

    it("keeps a split stock on one share basis instead of reporting a fake crash", async () => {
        const feed = intradayFeed()
        feed.snapshot = { ...base(), DDD: { c: 51, v: 3_000_000 }, EEE: { c: 9.9, v: 10 } }
        const result = await run(feed, INTRADAY)
        expect(result.gainers).toEqual([{ symbol: "DDD", name: "DDD Inc.", volume: 3_000_000, changePct: expect.closeTo(2, 9) }])
        expect(symbols(result.losers)).toEqual(["EEE"])
    })

    it("uses adjusted closes for change and recorded shares for volume on closed sessions", async () => {
        const calls: string[] = []
        const result = await run(closedFeed(), WEEKEND, ENV, calls)
        expect(result).toMatchObject({ sessionDate: "2026-12-04", session: "closed", asOf: "2026-12-04T21:00:00.000Z" })
        expect(result.mostActive.map(r => [r.symbol, r.volume])).toEqual([["HHH", 8_000_000.25], ["AAA", 7_000_000], ["BBB", 7_000_000]])
        expect(result.mostActive[0].changePct).toBeNull()
        expect(result.gainers.map(r => [r.symbol, r.volume])).toEqual([["AAA", 7_000_000], ["DDD", 1_000_000]])
        expect(result.gainers[1].changePct).toBeCloseTo(2, 9)
        expect(symbols(result.losers)).toEqual(["EEE", "BBB"])
        expect(calls.some(c => c.includes("/v2/snapshot/"))).toBe(false)
    })

    it("serves the last completed early-close session on a holiday", async () => {
        const feed = closedFeed()
        feed.grouped = {
            "2026-12-23:true": feed.grouped!["2026-12-03:true"],
            "2026-12-24:true": feed.grouped!["2026-12-04:true"],
            "2026-12-24:false": feed.grouped!["2026-12-04:false"],
        }
        const result = await run(feed, at("2026-12-25T15:00:00Z"))
        expect(result).toMatchObject({ sessionDate: "2026-12-24", session: "closed", asOf: "2026-12-24T18:00:00.000Z" })
    })

    it("accepts both documented daily-bar timestamps and drops bars from another day", async () => {
        const feed = closedFeed()
        const current = feed.grouped!["2026-12-04:true"]
        current.AAA = { ...current.AAA, t: easternInstant("2026-12-03", 21 * 60) }
        current.BBB = { ...current.BBB, t: easternInstant("2026-12-03", 0) }
        const result = await run(feed, WEEKEND)
        expect(symbols(result.gainers)).toContain("AAA")
        expect(symbols(result.losers)).not.toContain("BBB")
    })

    it("serves the post-close window from the snapshot labelled closed", async () => {
        const now = at("2026-12-07T21:30:00Z")
        const feed = intradayFeed(now)
        const result = await run(feed, now)
        expect(result).toMatchObject({ session: "closed", sessionDate: "2026-12-07" })
    })

    it("fails closed while the session's final daily bar is not published", async () => {
        const feed: Feed = { grouped: { "2026-12-04:true": priorBars() } }
        await expect(run(feed, at("2026-12-08T01:40:00Z"))).rejects.toMatchObject({ reason: "upstream" })
    })

    it("fails closed on a stale feed but tolerates isolated ticker gaps", async () => {
        const stale = intradayFeed()
        stale.snapshotUpdated = (INTRADAY - 15 * 60_000 - 6 * 60_000) * 1e6
        await expect(run(stale, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        // A millisecond `updated` would be read as 1970: never as fresh.
        const units = intradayFeed()
        units.snapshotUpdated = INTRADAY - 15 * 60_000
        await expect(run(units, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("fails closed on a partial snapshot, a reset day bar or a thin prior session", async () => {
        const partial = intradayFeed()
        for (const t of fillers.slice(0, 150)) delete partial.snapshot![t]
        await expect(run(partial, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const reset = intradayFeed()
        reset.snapshot = Object.fromEntries(Object.keys(reset.snapshot!).map(t => [t, { c: 0, v: 0 }]))
        await expect(run(reset, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const thin = intradayFeed()
        thin.grouped!["2026-12-04:true"] = { AAA: { c: 10 } }
        await expect(run(thin, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("ranks a valid regular price without volume and reads the reference at the session date", async () => {
        const feed = intradayFeed()
        feed.referenceDate = "2026-12-07"
        feed.snapshot = { ...base(), AAA: { c: 13, v: 0 }, BBB: { c: 9 } }
        const result = await run(feed, INTRADAY)
        expect(result.gainers).toEqual([{ symbol: "AAA", name: "Alpha Corp.", volume: null, changePct: expect.closeTo(30, 9) }])
        expect(result.losers[0]).toMatchObject({ symbol: "BBB", volume: null })
        expect(symbols(result.mostActive)).not.toContain("AAA")
        const weekend = closedFeed()
        weekend.referenceDate = "2026-12-04"
        await expect(run(weekend, WEEKEND)).resolves.toMatchObject({ sessionDate: "2026-12-04" })
    })

    it("takes the freshness watermark only from eligible listed symbols", async () => {
        const feed = intradayFeed()
        feed.snapshotUpdated = (INTRADAY - 15 * 60_000 - 10 * 60_000) * 1e6
        feed.snapshot!.SPY = { c: 600, v: 1, updated: (INTRADAY - 15 * 60_000) * 1e6 }
        feed.snapshot!.ZZZZ = { c: 5, v: 1, updated: (INTRADAY - 15 * 60_000) * 1e6 }
        feed.snapshot!.III = { c: 0, v: 0, updated: (INTRADAY - 15 * 60_000) * 1e6 }
        await expect(run(feed, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("rejects bulk payloads whose count, cursor or duplicates show partial data", async () => {
        const short = intradayFeed()
        short.snapshotExtra = tickers => ({ count: tickers.length + 1 })
        await expect(run(short, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const paged = intradayFeed()
        paged.snapshotExtra = () => ({ next_url: "https://api.massive.com/v2/snapshot/locale/us/markets/stocks/tickers?cursor=x" })
        await expect(run(paged, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const duplicate = intradayFeed()
        duplicate.snapshotExtra = tickers => ({ tickers: [...tickers, tickers[0]], count: tickers.length + 1 })
        await expect(run(duplicate, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const grouped = closedFeed()
        grouped.groupedExtra = rows => ({ resultsCount: rows.length - 1 })
        await expect(run(grouped, WEEKEND)).rejects.toMatchObject({ reason: "upstream" })
        const repeated = closedFeed()
        repeated.groupedExtra = rows => ({ results: [...rows, rows[0]], resultsCount: rows.length + 1 })
        await expect(run(repeated, WEEKEND)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("fails closed on incomplete reference pagination", async () => {
        const broken = intradayFeed()
        broken.fail = path => path.includes("cursor=p2") ? new Response("nope", { status: 502 }) : null
        await expect(run(broken, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const foreign = intradayFeed()
        foreign.pages = { cs1: { status: "OK", results: [], next_url: "https://evil.example/v3/reference/tickers?cursor=p2" } }
        await expect(run(foreign, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
        const truncated = intradayFeed()
        truncated.pages = { cs1: { status: "OK", results: [] } }
        await expect(run(truncated, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("maps provider throttling to capacity and errors to unavailable", async () => {
        const throttled = intradayFeed()
        throttled.fail = path => path.includes("/v2/snapshot/") ? new Response("{}", { status: 429, headers: { "Retry-After": "12" } }) : null
        await expect(run(throttled, INTRADAY)).rejects.toMatchObject({ reason: "capacity", cooldown: 12 })
        const denied = intradayFeed()
        denied.fail = path => path.includes("/v2/aggs/") ? new Response(JSON.stringify({ status: "NOT_AUTHORIZED" }), { status: 200 }) : null
        await expect(run(denied, INTRADAY)).rejects.toMatchObject({ reason: "upstream" })
    })

    it("shares one refresh per slot and never caches a failure", async () => {
        const calls: string[] = []
        const failing = intradayFeed()
        failing.fail = path => path.includes("/v2/snapshot/") ? new Response("down", { status: 500 }) : null
        await expect(run(failing, INTRADAY, ENV, calls)).rejects.toBeInstanceOf(MarketUnavailable)
        const first = await run(intradayFeed(), INTRADAY + 1_000, ENV, calls)
        const second = await run(intradayFeed(), INTRADAY + 2_000, ENV, calls)
        expect(second).toEqual(first)
        expect(calls.filter(c => c.includes("/v2/snapshot/"))).toHaveLength(2)
        expect(calls.filter(c => c.startsWith("/v3/reference/tickers"))).toHaveLength(3) // reference cached on success
    })
})

describe("GET /api/market-rankings route", () => {
    it("returns the wire contract, 503 when disabled and 429 when throttled", async () => {
        const { GET } = await import("../../app/api/market-rankings/route")
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(INTRADAY)
        vi.stubEnv("MASSIVE_MARKET_RANKINGS_ENABLED", "")
        let response = await GET()
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: "Full-market rankings are unavailable." })

        for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v)
        vi.stubGlobal("fetch", fakeFetch(intradayFeed()))
        response = await GET()
        expect(response.status).toBe(200)
        expect(response.headers.get("X-Finna-Volume-Scope")).toBe("provider-day-including-extended-hours")
        const body = await response.json()
        expect(Object.keys(body).sort()).toEqual(["asOf", "delayMinutes", "gainers", "losers", "mostActive", "session", "sessionDate"])
        expect(body.mostActive[0]).toEqual({ symbol: "HHH", name: null, volume: 20_000_000, changePct: null })

        durable.clear()
        vi.setSystemTime(INTRADAY + 120_000)
        const throttled = intradayFeed(INTRADAY + 120_000)
        throttled.fail = path => path.includes("/v2/aggs/") ? new Response("{}", { status: 429 }) : null
        vi.stubGlobal("fetch", fakeFetch(throttled))
        response = await GET()
        expect(response.status).toBe(429)
        expect(response.headers.get("Retry-After")).toBe("60")
        expect(await response.json()).toEqual({ error: "Full-market rankings are unavailable." })
    })
})
