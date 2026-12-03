import { describe, expect, test } from "vitest"
import { MarketAcquisition, type Acquired } from "../market-provider/acquisition"
import { candleRequest, candleResponse } from "../market-provider/candle-response"
import { FinazonMarket } from "../market-provider/finazon"
import { teslaReaggregate } from "../market-provider/tesla-history"

const now = Date.parse("2026-12-02T21:55:00Z")
const bar = (date: string, c: number, h = c + 1, l = c - 1) =>
    ({ t: Date.parse(date.length === 10 ? date + "T05:00:00Z" : date) / 1000, o: c, h, l, c, v: 100 })

function fixture(rows: (params: URLSearchParams) => ReturnType<typeof bar>[]) {
    const cache = new Map<string, Acquired>()
    const calls: URLSearchParams[] = []
    const budgets: number[] = []
    const env = { FINAZON_API_KEY: "fixture" }
    const rpc = async (name: string, args: Record<string, unknown>) => {
        const key = String(args.p_key)
        if (name === "market_read") {
            return Object.fromEntries((args.p_keys as string[]).map(key => [key, cache.get(key)]))
        }
        if (name === "market_acquire") {
            budgets.push(Number(args.p_limit))
            return cache.has(key) ? { status: "hit", value: cache.get(key) } : { status: "claimed" }
        }
        if (name === "market_finish" && args.p_value) cache.set(key, args.p_value as Acquired)
        return true
    }
    const fetcher = (async (url: string) => {
        const params = new URL(url).searchParams
        calls.push(params)
        return Response.json({ data: rows(params) })
    }) as typeof fetch
    const market = new FinazonMarket(new MarketAcquisition(rpc, env), fetcher, env, () => now)
    function read(symbol: string, range: string) {
        const request = candleRequest(new URLSearchParams({ range }), now)
        return market.history(symbol, request.timeframe, request.start, request.rows, request.adjustment)
    }
    return { calls, budgets, market, read }
}

describe("long Finazon charts", () => {
    test("keeps the ETF five-year weekly cache distinct from unbounded monthly All and verifies the first date", async () => {
        const setup = fixture(params => {
            switch (params.get("interval")) {
                case "1w": return [bar("2021-11-29", 440), bar("2026-11-30", 720)]
                case "1mo": return [bar("1993-01-01", 45), bar("1993-02-01", 44), bar("2026-11-01", 720)]
                default: return [bar("1993-01-29", 43), bar("1993-02-01", 44)]
            }
        })
        const five = await setup.read("SPY", "5Y")
        const all = await setup.read("SPY", "ALL")
        expect(five.series[0].t).toContain("2021-11-29")
        expect(all).toMatchObject({ resolution: "monthly", earliestPrecision: "day", rowLimited: false })
        expect(all.series[0].t).toContain("1993-01-29")
        expect(candleResponse("SPY", "ALL", all.series)).toMatchObject({ range: "ALL", earliest: "1993-01-29", coversAllHistory: false })
        expect(setup.calls.map(p => p.get("interval"))).toEqual(["1w", "1mo", "1d"])
        expect(setup.calls[0].get("page_size")).toBe("300")
        expect(setup.calls[1].has("start_at")).toBe(false)
        expect(setup.calls[1].get("page_size")).toBe("1000")
        expect(setup.calls.every(p => p.get("adjust") === "splits")).toBe(true)
        expect(setup.budgets.every(limit => limit === 4)).toBe(true)
        const request = candleRequest(new URLSearchParams("range=ALL&interval=5min"), now)
        expect(request.timeframe).toBe("1Month")
        const cached = await setup.market.cachedHistory(["SPY"], request.timeframe, request.start, request.rows, request.adjustment)
        expect(cached[0]?.series).toEqual(all.series)
        expect(setup.calls).toHaveLength(3)
    })

    test("uses qualifying daily and intraday density for short listings", async () => {
        const setup = fixture(params => {
            if (params.get("interval") === "1mo") return [bar("2026-12-01", 25)]
            if (params.get("interval") === "1d" && params.get("ticker") === "NEW") {
                return ["2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01"].map((date, i) => bar(date, 25 + i))
            }
            if (params.get("interval") === "1d") return [bar("2026-12-02", 25)]
            return [bar("2026-12-02T13:00:00Z", 30), bar("2026-12-02T14:30:00Z", 25), bar("2026-12-02T14:35:00Z", 26)]
        })
        const daily = await setup.read("NEW", "ALL")
        expect(daily).toMatchObject({ resolution: "daily", earliestPrecision: "day" })
        expect(daily.series).toHaveLength(4)
        const intraday = await setup.read("IPO", "ALL")
        expect(intraday).toMatchObject({ resolution: "intraday", earliestPrecision: "day" })
        expect(intraday.series.map(p => p.c)).toEqual([25, 26])
        expect(setup.calls.map(p => p.get("interval"))).toEqual(["1mo", "1d", "1mo", "1d", "5m"])
    })

    test.each([
        ["actual June 29 open", [bar("2010-06-29T04:00:00Z", 1.59), bar("2010-06-30T04:00:00Z", 1.59)], "day", "2010-06-29"],
        ["first admissible sample later", [bar("2010-06-30T04:00:00Z", 1.59)], "day", "2010-06-30"],
        ["only the IPO pricing date", [], "month", "2010-06"],
    ] as const)("uses Tesla opening evidence at the right precision for %s", async (_, available, precision, earliest) => {
        const bucket = bar("2010-06-28T04:00:00Z", 1.59)
        const setup = fixture(params => params.get("interval") === "1mo"
            ? [bucket, bar("2010-07-01T04:00:00Z", 1.3), bar("2026-11-01", 423)]
            // On June 29 in UTC, but still an inadmissible June 28 NY session.
            : [bar("2010-06-29T02:00:00Z", 1.59), ...available])
        const all = await setup.read("TSLA", "ALL")
        expect(all.earliestPrecision).toBe(precision)
        const body = candleResponse("TSLA", "ALL", all.series, "1Month", now, all.earliestPrecision)
        expect(body).toMatchObject({ earliest, coversAllHistory: false })
        expect(body.points[0].t).toBe(available[0]?.t ?? bucket.t)
        const request = candleRequest(new URLSearchParams("range=ALL"), now)
        const [warm] = await setup.market.cachedHistory(["TSLA"], request.timeframe, request.start, request.rows, request.adjustment)
        expect(warm?.series).toEqual(all.series)
        expect(warm?.earliestPrecision).toBe(precision)
        expect(setup.calls).toHaveLength(2)
    })

    test("rebuilds the affected Tesla weekly bars from normalized sessions and shares their fixed repair key", async () => {
        const daily: ReturnType<typeof bar>[] = []
        for (const t = new Date("2022-04-01T12:00:00Z"); t < new Date("2022-09-01T12:00:00Z"); t.setUTCDate(t.getUTCDate() + 1)) {
            const day = t.toISOString().slice(0, 10)
            if (t.getUTCDay() % 6 === 0 || ["2022-04-15", "2022-05-30", "2022-06-20", "2022-07-04"].includes(day)) continue
            daily.push(day === "2022-08-24" ? bar(day, 891.29, 910.94, 889.5) :
                day === "2022-08-25" ? bar(day, 296.07, 302.96, 291.6) :
                bar(day, day >= "2022-04-26" && day < "2022-08-25" ? 870 : 290))
        }
        const setup = fixture(params => params.get("interval") === "1d" ? daily :
            [bar("2022-08-15", 890, 944, 877.5), bar("2022-08-22", 288.09, 910.94, 287.47), bar("2023-02-27", 198.3, 20801)])
        const result = await setup.read("TSLA", "5Y")
        expect(result.series.map(p => p.c)).toEqual([290, 290, 198.3])
        expect(result.series[1].h).toBeCloseTo(910.94 / 3)
        expect(result.series[2].h).toBe(20801)
        expect(setup.calls.map(p => p.get("page_size"))).toEqual(["300", "160"])
        await setup.read("TSLA", "5Y")
        expect(setup.calls).toHaveLength(2)
        expect(teslaReaggregate(result.series, [], false)).toBeNull()
    })
})
