import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { MarketAcquisition, MarketUnavailable, type Acquired } from "../market-provider/acquisition"
import { candleRequest } from "../market-provider/candle-response"
import { easternInstant, equityCloseMinute } from "../market-provider/equity-sessions"
import { FinazonMarket } from "../market-provider/finazon"
import {
    evaluateSession, finazonMarketRankings, rankingCandidates, rankRows, RANKED_SYMBOLS, sharedMarketRankings,
} from "../market-provider/finazon-rankings"

const routeMarket = vi.hoisted(() => ({ current: null as unknown }))
vi.mock("../market-provider/production", () => ({ productionMarket: () => routeMarket.current }))

const at = (iso: string) => Date.parse(iso)
const SIX = [...RANKED_SYMBOLS]

/** One symbol's regular session on one day. Extended-hours bars are always added with absurd prices and volume. */
type Spec = { base: number; volume: number; through?: number; last?: number; gaps?: number[]; zeroVolume?: number[] }
type Feed = Record<string, Record<string, Spec>> // symbol -> session day -> spec

function rowsFor(days: Record<string, Spec>, now: number) {
    const rows: Record<string, number>[] = []
    for (const [day, spec] of Object.entries(days)) {
        const close = equityCloseMinute(day)!
        const end = spec.through ?? close
        for (let minute = 240; minute < 1200; minute += 5) {
            const t = easternInstant(day, minute)!
            if (t > now) continue
            if (minute < 570 || minute >= close) {
                rows.push({ t: t / 1000, o: 999, h: 999, l: 999, c: 999, v: 1e9 })
                continue
            }
            if (minute >= end || spec.gaps?.includes(minute)) continue
            const c = minute === end - 5 && spec.last !== undefined ? spec.last : spec.base
            rows.push({ t: t / 1000, o: c, h: c, l: c, c, v: spec.zeroVolume?.includes(minute) ? 0 : spec.volume })
        }
    }
    return rows.reverse() // the canonical chart request is order=desc
}

/** The same spec for every symbol, with per-symbol overrides. */
function day(base: Spec, overrides: Record<string, Partial<Spec>> = {}) {
    return Object.fromEntries(SIX.map(symbol => [symbol, { ...base, ...overrides[symbol] }])) as Record<string, Spec>
}
function feedOf(days: Record<string, Record<string, Spec>>): Feed {
    return Object.fromEntries(SIX.map(symbol =>
        [symbol, Object.fromEntries(Object.entries(days).map(([date, specs]) => [date, specs[symbol]]))]))
}

/** Monday 2026-12-07 session, base prices against a 100 prior close. */
const MONDAY = { base: 0, volume: 0 }
function monday(through: number, overrides: Record<string, Partial<Spec>> = {}) {
    const prices: Record<string, Partial<Spec>> = {
        AAPL: { base: 103, volume: 50 }, AMZN: { base: 101, volume: 40 }, GOOGL: { base: 99, volume: 30 },
        JPM: { base: 100, volume: 20 }, MSFT: { base: 97, volume: 60 }, NVDA: { base: 102, volume: 40 },
    }
    return day({ ...MONDAY, through }, Object.fromEntries(SIX.map(s => [s, { ...prices[s], ...overrides[s] }])))
}
const flat = (overrides: Record<string, Partial<Spec>> = {}) => day({ base: 100, volume: 10 }, overrides)

function harness(feed: Feed, options: { claims?: number; retryIn?: number; env?: Record<string, string>; fail?: string[] } = {}) {
    const cache = new Map<string, Acquired>()
    const fetched: URLSearchParams[] = []
    let claims = options.claims ?? Infinity
    const env = { FINAZON_API_KEY: "fixture", ...options.env }
    const rpc = async (name: string, args: Record<string, unknown>) => {
        const key = String(args.p_key)
        if (name === "market_read") return Object.fromEntries((args.p_keys as string[]).map(k => [k, cache.get(k)]))
        if (name === "market_acquire") {
            const held = cache.get(key)
            if (held && held.expiresAt! > Date.now() / 1000) return { status: "hit", value: held }
            if (claims-- <= 0) return { status: "limited", retryAt: Date.now() / 1000 + (options.retryIn ?? 45) }
            return { status: "claimed" }
        }
        if (name === "market_finish" && args.p_value) cache.set(key, args.p_value as Acquired)
        return true
    }
    const fetcher = (async (url: string) => {
        const params = new URL(url).searchParams
        fetched.push(params)
        const ticker = params.get("ticker")!
        if (options.fail?.includes(ticker)) return new Response("down", { status: 500 })
        return Response.json({ data: rowsFor(feed[ticker] ?? {}, Date.now()) })
    }) as typeof fetch
    const market = new FinazonMarket(new MarketAcquisition(rpc, env), fetcher, env, () => Date.now())
    return {
        market, fetched, env,
        /** Warm the canonical chart entries, as Stock Detail's 1D view does. */
        async prime(now: number, symbols: string[] = SIX) {
            vi.setSystemTime(now)
            const request = candleRequest(new URLSearchParams({ range: "1D" }), now)
            for (const symbol of symbols) await market.history(symbol, request.timeframe, request.start, request.rows, request.adjustment)
        },
        run(now: number) {
            vi.setSystemTime(now)
            return finazonMarketRankings(market, now, env)
        },
    }
}

const symbols = (rows: { symbol: string }[]) => rows.map(row => row.symbol)
const MON_1102 = at("2026-12-07T16:02:00Z")
const SATURDAY = at("2026-12-05T17:00:00Z")
const weekFeed = (today: Record<string, Spec>, friday = flat()) =>
    feedOf({ "2026-12-03": flat(), "2026-12-04": friday, "2026-12-07": today })

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }))
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe("market rankings sessions", () => {
    it("tries the current session once a bar can have completed, then only the latest completed one", () => {
        expect(rankingCandidates(at("2026-12-07T14:34:00Z")).map(c => [c.day, c.live])).toEqual([["2026-12-04", false]])
        expect(rankingCandidates(at("2026-12-07T14:35:00Z"))).toEqual([
            { day: "2026-12-07", prior: "2026-12-04", close: 960, live: true },
            { day: "2026-12-04", prior: "2026-12-03", close: 960, live: false },
        ])
        expect(rankingCandidates(SATURDAY)).toEqual([{ day: "2026-12-04", prior: "2026-12-03", close: 960, live: false }])
        expect(rankingCandidates(at("2026-12-25T15:00:00Z"))).toEqual([{ day: "2026-12-24", prior: "2026-12-23", close: 780, live: false }])
        expect(() => rankingCandidates(at("2029-01-03T16:00:00Z"))).toThrow(MarketUnavailable)
    })

    it("orders by volume and signed change with an ASCII tiebreak, three per list", () => {
        const ranked = rankRows([
            { symbol: "b", volume: 5, changePct: 1 }, { symbol: "B", volume: 5, changePct: 1 },
            { symbol: "A", volume: 5, changePct: -1 }, { symbol: "C", volume: 1, changePct: 0 },
            { symbol: "D", volume: 9, changePct: 2 },
        ])
        expect(symbols(ranked.mostActive)).toEqual(["D", "A", "B"])
        expect(symbols(ranked.gainers)).toEqual(["D", "B", "b"])
        expect(symbols(ranked.losers)).toEqual(["A"])
        // Movers: either sign by magnitude, a zero change never moves, ASCII among equal magnitudes.
        expect(symbols(ranked.movers)).toEqual(["D", "A", "B"])
    })

    it("ranks movers by absolute change with signs kept, ties by ASCII ticker, three at most", () => {
        const ranked = rankRows([
            { symbol: "UP1", volume: 1, changePct: 1.5 }, { symbol: "DN2", volume: 1, changePct: -2.5 },
            { symbol: "TIE", volume: 1, changePct: 2.5 }, { symbol: "ZERO", volume: 1, changePct: 0 },
            { symbol: "NEG0", volume: 1, changePct: -0 }, { symbol: "DN1", volume: 1, changePct: -0.25 },
            { symbol: "BIG", volume: 1, changePct: -9 },
        ])
        expect(ranked.movers.map(row => [row.symbol, row.changePct])).toEqual([["BIG", -9], ["DN2", -2.5], ["TIE", 2.5]])
        expect(symbols(ranked.gainers)).toEqual(["TIE", "UP1"])
        expect(symbols(ranked.losers)).toEqual(["BIG", "DN2", "DN1"])
        for (const row of ranked.gainers) expect(row.changePct).toBeGreaterThan(0)
        for (const row of ranked.losers) expect(row.changePct).toBeLessThan(0)
    })

    it("leaves every price-move group empty when nothing moved", () => {
        const ranked = rankRows([{ symbol: "A", volume: 3, changePct: 0 }, { symbol: "B", volume: 0, changePct: -0 }])
        expect(ranked).toEqual({ mostActive: [{ symbol: "A", volume: 3, changePct: 0 }], movers: [], gainers: [], losers: [] })
        expect(rankRows([])).toEqual({ mostActive: [], movers: [], gainers: [], losers: [] })
    })
})

describe("market rankings evidence", () => {
    it("ranks the same six at one shared cutoff from the canonical split-adjusted 5-minute series", async () => {
        // MSFT's newest bar ends 10:55; the others reach 11:00 with a wild last print.
        const h = harness(weekFeed(monday(660, { AAPL: { last: 150 }, MSFT: { through: 655 } })))
        await h.prime(MON_1102)
        const before = h.fetched.length
        const result = await h.run(MON_1102)
        expect(h.fetched.length).toBe(before) // the cache Stock Detail warmed answers
        expect(result).toMatchObject({ sessionDate: "2026-12-07", session: "intraday", delayMinutes: 0, asOf: "2026-12-07T15:55:00.000Z" })
        expect(result.scope).toEqual({ provider: "finazon-basic", symbols: SIX, volumeBasis: "regular-session-feed" })
        // 17 bars 09:30..10:50; extended-hours bars and AAPL's 10:55 print are outside the cutoff.
        expect(result.mostActive).toEqual([
            { symbol: "MSFT", name: "Microsoft Corp.", volume: 1020, changePct: expect.closeTo(-3, 9), price: 97 },
            { symbol: "AAPL", name: "Apple Inc.", volume: 850, changePct: expect.closeTo(3, 9), price: 103 },
            { symbol: "AMZN", name: "Amazon.com Inc.", volume: 680, changePct: expect.closeTo(1, 9), price: 101 },
        ])
        expect(symbols(result.gainers)).toEqual(["AAPL", "NVDA", "AMZN"])
        expect(symbols(result.losers)).toEqual(["MSFT", "GOOGL"])
        // AAPL and MSFT move by the same magnitude in opposite directions: ASCII decides, signs survive.
        expect(result.movers.map(row => [row.symbol, row.price])).toEqual([["AAPL", 103], ["MSFT", 97], ["NVDA", 102]])
        expect(result.movers.map(row => Math.sign(row.changePct!))).toEqual([1, -1, 1])
        for (const list of [result.mostActive, result.movers, result.gainers, result.losers]) {
            expect(SIX).toEqual(expect.arrayContaining(symbols(list)))
            // Every price is the cutoff close changePct came from (prior close 100), never AAPL's newer 150 print.
            for (const row of list) expect(row.changePct).toBeCloseTo((row.price / 100 - 1) * 100, 9)
        }
        expect(result.mostActive.find(row => row.symbol === "AAPL")!.price).toBe(103)
    })

    it("serves the latest completed session outside hours and the early close on a holiday", async () => {
        const h = harness(feedOf({
            "2026-12-03": flat(), "2026-12-04": flat({ NVDA: { base: 110, volume: 99 } }),
        }))
        await h.prime(SATURDAY)
        const weekend = await h.run(SATURDAY)
        expect(weekend).toMatchObject({ sessionDate: "2026-12-04", session: "closed", asOf: "2026-12-04T21:00:00.000Z" })
        expect(weekend.mostActive[0]).toEqual({ symbol: "NVDA", name: "NVIDIA Corp.", volume: 99 * 78, changePct: expect.closeTo(10, 9), price: 110 })
        expect(weekend.movers).toEqual([weekend.mostActive[0]])
        expect(symbols(weekend.mostActive)).toEqual(["NVDA", "AAPL", "AMZN"])
        expect(weekend.losers).toEqual([])

        const holiday = at("2026-12-25T15:00:00Z")
        const x = harness(feedOf({ "2026-12-23": flat(), "2026-12-24": flat({ JPM: { base: 95, volume: 10 } }) }))
        await x.prime(holiday)
        const result = await x.run(holiday)
        expect(result).toMatchObject({ sessionDate: "2026-12-24", session: "closed", asOf: "2026-12-24T18:00:00.000Z" })
        expect(result.losers).toEqual([{ symbol: "JPM", name: "JPMorgan Chase & Co.", volume: 420, changePct: expect.closeTo(-5, 9), price: 95 }])
        expect(result.movers).toEqual(result.losers)
        expect(result.gainers).toEqual([])
    })

    it("never compares mixed sessions at the open", async () => {
        const open = at("2026-12-07T14:41:00Z") // 09:41 ET: two bars can be complete
        const partial = harness(weekFeed(monday(580, { JPM: { through: 570 }, MSFT: { through: 570 }, NVDA: { through: 570 } })))
        await partial.prime(open)
        await expect(partial.run(open)).resolves.toMatchObject({ sessionDate: "2026-12-04", session: "closed", asOf: "2026-12-04T21:00:00.000Z" })
        const all = harness(weekFeed(monday(580)))
        await all.prime(open)
        const result = await all.run(open)
        expect(result).toMatchObject({ sessionDate: "2026-12-07", session: "intraday", asOf: "2026-12-07T14:40:00.000Z" })
        expect(result.mostActive[0]).toMatchObject({ symbol: "MSFT", volume: 120 })
    })

    it("labels a complete current session closed once its closing bar is in", async () => {
        const evening = at("2026-12-07T22:00:00Z")
        const h = harness(weekFeed(monday(960)))
        await h.prime(evening)
        await expect(h.run(evening)).resolves.toMatchObject({ sessionDate: "2026-12-07", session: "closed", asOf: "2026-12-07T21:00:00.000Z" })
    })

    it("requires every bar from the open, counting a measured zero interval as zero", async () => {
        const gap = harness(weekFeed(monday(660, { JPM: { gaps: [600] } })))
        await gap.prime(MON_1102)
        // Today cannot rank for all six, so the verified prior session answers.
        await expect(gap.run(MON_1102)).resolves.toMatchObject({ sessionDate: "2026-12-04", session: "closed" })
        const zero = harness(weekFeed(monday(660, { MSFT: { zeroVolume: [600] } })))
        await zero.prime(MON_1102)
        const result = await zero.run(MON_1102)
        expect(result).toMatchObject({ sessionDate: "2026-12-07", session: "intraday" })
        expect(result.mostActive[0]).toMatchObject({ symbol: "MSFT", volume: 60 * 17 })
        // A symbol whose every interval measured zero still moves, but is never most active.
        const silent = harness(weekFeed(monday(660, { JPM: { base: 104, zeroVolume: Array.from({ length: 18 }, (_, i) => 570 + i * 5) } })))
        await silent.prime(MON_1102)
        const quiet = await silent.run(MON_1102)
        expect(quiet.gainers[0]).toMatchObject({ symbol: "JPM", volume: 0 })
        expect(symbols(quiet.mostActive)).not.toContain("JPM")
        // A fresh read that still lacks Friday's closing bar is genuine missing data: 503, no retry loop.
        const h = harness(feedOf({ "2026-12-03": flat(), "2026-12-04": flat({ JPM: { gaps: [955] } }) }))
        await h.prime(SATURDAY)
        await expect(h.run(SATURDAY)).rejects.toMatchObject({ reason: "upstream" })
        // Without a prior closing bar there is no change to rank, today included.
        const noPrior = harness(weekFeed(monday(660), flat({ JPM: { gaps: [955] } })))
        const later = MON_1102 + 60_000
        await noPrior.prime(later)
        await expect(noPrior.run(later)).rejects.toMatchObject({ reason: "upstream" })
    }, 15_000) // five full fixtures: CPU-bound, and slow only under a parallel full-suite run

    it("requires a finite positive close at the cutoff and at the prior close", async () => {
        // The adapter drops a non-positive print, so it is a gap: the shared cutoff steps back for all six.
        const h = harness(weekFeed(monday(660, { JPM: { last: 0 } })))
        await h.prime(MON_1102)
        const result = await h.run(MON_1102)
        expect(result).toMatchObject({ sessionDate: "2026-12-07", session: "intraday", asOf: "2026-12-07T15:55:00.000Z" })
        for (const list of [result.mostActive, result.movers, result.gainers, result.losers])
            for (const row of list) expect(row.price).toBeGreaterThan(0)

        // Evaluation itself refuses non-positive or non-finite closes on either side of the change.
        const bars = (day: string, closes: Record<number, number>) => Object.entries(closes).map(([minute, c]) =>
            ({ t: new Date(easternInstant(day, Number(minute))!).toISOString(), o: c, h: c, l: c, c, v: 10 }))
        const candidate = rankingCandidates(SATURDAY)[0]
        const series = (friday: number, thursday: number) => [
            ...bars("2026-12-03", { 955: thursday }),
            ...bars("2026-12-04", Object.fromEntries(Array.from({ length: 78 }, (_, i) => [570 + i * 5, friday]))),
        ]
        const verdict = evaluateSession(["AAPL"], [series(104, 100)], candidate, SATURDAY)
        expect(verdict?.rows).toEqual([{ symbol: "AAPL", volume: 780, changePct: expect.closeTo(4, 9), price: 104 }])
        for (const [friday, thursday] of [[0, 100], [-5, 100], [Infinity, 100], [Number.NaN, 100], [104, 0], [104, -1], [104, Infinity]])
            expect(evaluateSession(["AAPL"], [series(friday, thursday)], candidate, SATURDAY)).toBeNull()
    })

    it("leaves movers, gainers and losers empty for an all-flat session but keeps volume", async () => {
        const still = harness(feedOf({ "2026-12-03": flat(), "2026-12-04": flat() }))
        await still.prime(SATURDAY)
        const quiet = await still.run(SATURDAY)
        expect(quiet).toMatchObject({ sessionDate: "2026-12-04", movers: [], gainers: [], losers: [] })
        expect(symbols(quiet.mostActive)).toEqual(["AAPL", "AMZN", "GOOGL"])
        expect(quiet.mostActive.map(row => [row.changePct, row.price])).toEqual([[0, 100], [0, 100], [0, 100]])
    })

    it("does not rank a partial session older than 15 minutes", async () => {
        const stale = at("2026-12-07T16:30:00Z") // 11:30 ET, vendor data ends 11:00
        const h = harness(weekFeed(monday(660)))
        await h.prime(stale)
        await expect(h.run(stale)).resolves.toMatchObject({ sessionDate: "2026-12-04", session: "closed" })
        const fresh = at("2026-12-07T16:15:00Z")
        const ok = harness(weekFeed(monday(660)))
        await ok.prime(fresh)
        await expect(ok.run(fresh)).resolves.toMatchObject({ session: "intraday", asOf: "2026-12-07T16:00:00.000Z" })
        // Stale today and no verified prior session: warming until the cached series expires.
        const neither = harness(weekFeed(monday(660), flat({ AAPL: { gaps: [700] } })))
        await neither.prime(stale)
        await expect(neither.run(stale)).rejects.toMatchObject({ reason: "capacity", cooldown: 300 })
    })
})

describe("market rankings acquisition", () => {
    it("warms a cold cache within the supporting budget and answers warming meanwhile", async () => {
        const h = harness(weekFeed(monday(660)))
        await expect(h.run(MON_1102)).rejects.toMatchObject({ reason: "capacity", cooldown: 60 })
        expect(h.fetched).toHaveLength(2) // FINAZON_RPM_TIME_SERIES 4 leaves 2 for supporting demand
        await expect(h.run(MON_1102 + 60_000)).rejects.toMatchObject({ reason: "capacity" })
        expect(h.fetched).toHaveLength(4)
        const result = await h.run(MON_1102 + 120_000)
        expect(result).toMatchObject({ session: "intraday", asOf: "2026-12-07T16:00:00.000Z" })
        expect(h.fetched).toHaveLength(6)
        expect(new Set(h.fetched.map(p => p.get("ticker")))).toEqual(new Set(SIX))
        for (const params of h.fetched) {
            expect(Object.fromEntries(params)).toEqual({
                ticker: params.get("ticker"), interval: "5m", order: "desc", prepost: "true", adjust: "splits", page_size: "1000", page: "0",
            })
        }
    })

    it("refreshes only expired lagging symbols and stays within budget", async () => {
        const feed = weekFeed(monday(660))
        const h = harness(feed)
        await h.prime(MON_1102)
        // Ten minutes on, the cached series are expired and behind the 11:10 bar.
        for (const symbol of SIX) feed[symbol]["2026-12-07"] = { ...feed[symbol]["2026-12-07"], through: 670 }
        const before = h.fetched.length
        const result = await h.run(MON_1102 + 10 * 60_000)
        expect(h.fetched.length - before).toBe(2)
        // Two refreshed symbols reach 11:10, the rest stay at 11:00: one shared cutoff.
        expect(result).toMatchObject({ session: "intraday", asOf: "2026-12-07T16:00:00.000Z" })
    })

    it("answers warming with the shared quota's retry time when acquisitions are refused", async () => {
        const h = harness(weekFeed(monday(660)), { claims: 0, retryIn: 45 })
        await expect(h.run(MON_1102)).rejects.toMatchObject({ reason: "capacity", cooldown: 45 })
        expect(h.fetched).toHaveLength(0)
    })

    it("is unavailable, not warming, when the configured budget is zero", async () => {
        for (const env of [{ FINAZON_RPM_TIME_SERIES: "0" }, { FINAZON_RPM_TOTAL: "0" }] as Record<string, string>[]) {
            const h = harness(weekFeed(monday(660)), { env })
            await expect(h.run(MON_1102)).rejects.toMatchObject({ reason: "upstream" })
            expect(h.fetched).toHaveLength(0)
        }
        // A rankable cached verdict still answers.
        const warm = harness(weekFeed(monday(660)))
        await warm.prime(MON_1102)
        const later = MON_1102 + 10 * 60_000
        vi.setSystemTime(later)
        const before = warm.fetched.length
        await expect(finazonMarketRankings(warm.market, later, { ...warm.env, FINAZON_RPM_TIME_SERIES: "0" }))
            .resolves.toMatchObject({ session: "intraday" })
        expect(warm.fetched.length).toBe(before)
    })

    it("fails closed without retry advice when the provider errors", async () => {
        const h = harness(weekFeed(monday(660)), { env: { FINAZON_RPM_TIME_SERIES: "8" }, fail: ["NVDA"] })
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        await expect(h.run(MON_1102)).rejects.toMatchObject({ reason: "upstream" })
        expect(h.fetched).toHaveLength(6)
    })

    it("coalesces concurrent requests into one evaluation", async () => {
        const h = harness(weekFeed(monday(660)), { env: { FINAZON_RPM_TIME_SERIES: "8" } })
        vi.setSystemTime(MON_1102)
        const first = sharedMarketRankings(h.market, MON_1102, h.env)
        const second = sharedMarketRankings(h.market, MON_1102, h.env)
        expect(second).toBe(first)
        await expect(first).resolves.toMatchObject({ session: "intraday" })
        expect(h.fetched).toHaveLength(6)
    })
})

describe("GET /api/market-rankings", () => {
    const request = (query = "?scope=finazon-basic") => new NextRequest("https://app.finnacalc.com/api/market-rankings" + query)

    it("requires the finazon-basic opt-in before acquiring anything", async () => {
        const { GET } = await import("../../app/api/market-rankings/route")
        const cachedHistory = vi.fn()
        routeMarket.current = { cachedHistory, history: vi.fn() }
        for (const query of ["", "?scope=full-market"]) {
            const response = await GET(request(query))
            expect(response.status).toBe(503)
            expect(await response.json()).toEqual({ error: "Rankings are unavailable." })
        }
        expect(cachedHistory).not.toHaveBeenCalled()
    })

    it("returns the wire contract with scope and source headers", async () => {
        const { GET } = await import("../../app/api/market-rankings/route")
        const h = harness(weekFeed(monday(660)))
        await h.prime(MON_1102)
        vi.stubEnv("FINAZON_API_KEY", "fixture")
        routeMarket.current = h.market
        const response = await GET(request())
        expect(response.status).toBe(200)
        expect(response.headers.get("X-Finna-Market-Source")).toBe("finazon-v1")
        expect(response.headers.get("X-Finna-Volume-Scope")).toBe("regular-session-feed")
        expect(response.headers.get("Cache-Control")).toBe("no-store")
        const body = await response.json()
        // Additive only: every field older clients decode is unchanged, `movers` and `price` are new.
        expect(Object.keys(body).sort()).toEqual(["asOf", "delayMinutes", "gainers", "losers", "mostActive", "movers", "scope", "session", "sessionDate"])
        expect(body).toMatchObject({ sessionDate: "2026-12-07", session: "intraday", asOf: "2026-12-07T16:00:00.000Z", delayMinutes: 0 })
        expect(body.scope).toEqual({ provider: "finazon-basic", symbols: SIX, volumeBasis: "regular-session-feed" })
        for (const list of ["mostActive", "movers", "gainers", "losers"]) {
            for (const row of body[list]) {
                expect(Object.keys(row).sort()).toEqual(["changePct", "name", "price", "symbol", "volume"])
                expect(Number.isFinite(row.price) && row.price > 0).toBe(true)
            }
        }
        expect(body.mostActive.map((row: { symbol: string; volume: number }) => [row.symbol, row.volume]))
            .toEqual([["MSFT", 1080], ["AAPL", 900], ["AMZN", 720]])
        expect(body.movers.map((row: { symbol: string }) => row.symbol)).toEqual(["AAPL", "MSFT", "NVDA"])
    })

    it("answers 429 rankings_warming with Retry-After while warming and 503 otherwise", async () => {
        const { GET } = await import("../../app/api/market-rankings/route")
        const cold = harness(weekFeed(monday(660)))
        vi.setSystemTime(MON_1102)
        routeMarket.current = cold.market
        let response = await GET(request())
        expect(response.status).toBe(429)
        expect(response.headers.get("Retry-After")).toBe("60")
        expect(await response.json()).toEqual({ error: "Rankings are updating.", code: "rankings_warming", retryAfterSeconds: 60 })

        const missing = harness(feedOf({ "2026-12-03": flat(), "2026-12-04": flat({ JPM: { gaps: [955] } }) }))
        await missing.prime(SATURDAY)
        routeMarket.current = missing.market
        response = await GET(request())
        expect(response.status).toBe(503)
        expect(response.headers.get("Retry-After")).toBeNull()
        expect(await response.json()).toEqual({ error: "Rankings are unavailable." })
    })
})
