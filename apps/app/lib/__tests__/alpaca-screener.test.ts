import { describe, expect, it, vi } from "vitest"
import { alpacaScreenerData, isCompletedScreenerWeek, latestCompletedScreenerSession, recoverScreenerShareCount, refreshAlpacaScreener, screenerCohort, screenerFundamentalsSession, screenerHistory, screenerRow, screenerSession, screenerWeek } from "../market-provider/alpaca-screener"

const now = Date.parse("2027-02-26T16:30:00Z")
const session = screenerSession(now)!
const reference = { fund: "IWB" as const, fundRank: 1, symbol: "TEST", sharesOutstanding: 500_000_000, sharesAsOf: "2027-01-31",
    referencePriceUsd: 19, epsTtmUsd: 2 }
const bar = (day: string, c: number, v: number) => ({ t: day + "T05:00:00Z", c, v })

describe("private Alpaca screener", () => {
    it("uses comparable historical anchors and current volume for the two lookbacks", () => {
        const history = screenerHistory(session.day, [
            bar("2026-08-26", 10, 100), bar("2027-01-26", 16, 300), bar("2027-02-25", 19, 500),
            bar(session.day, 21, 10_000),
        ])
        const stock = screenerRow(reference, {
            latestTrade: { t: new Date(now).toISOString(), p: 20 },
            dailyBar: bar(session.day, 20, 200),
        }, history, session, now)
        expect(stock).toMatchObject({
            price_usd: 20, market_cap_usd: 9_500_000_000, market_cap_uses_live_price: false,
            volume: 200, change_pct_1m: 25, change_pct_6m: 100, relative_volume_1m: 0.5,
            relative_volume_6m: 2 / 3, eps_ttm_usd: 2, pe_ttm: 10,
        })
    })

    it("leaves unknown prices and returns empty and skips nonpositive P/E", () => {
        const history = screenerHistory(session.day, [bar("2027-02-25", 19, 500)])
        const early = screenerRow(reference, {
            latestTrade: { t: "2027-02-26T14:29:00Z", p: 20 },
            dailyBar: bar("2027-02-25", 19, 200),
        }, history, session, now)
        expect(early).toMatchObject({ price_usd: null, volume: null, market_cap_usd: 9_500_000_000,
            market_cap_uses_live_price: false, change_pct_1m: null, change_pct_6m: null, pe_ttm: null })
        expect(screenerRow({ ...reference, epsTtmUsd: -2 }, {
            latestTrade: { t: new Date(now).toISOString(), p: 20 },
        }, history, session, now).pe_ttm).toBeNull()
    })

    const cohortFixture = () => Array.from({ length: 2000 }, (_, i) => ({
        ...reference, symbol: `T${i}`, fund: i < 1000 ? "IWB" as const : "IWM" as const, fundRank: i % 1000 + 1,
    }))

    it("requires 1,000 unique stocks and complete ranks from each fund", () => {
        const candidates = cohortFixture()
        const selected = screenerCohort([...candidates].reverse())
        expect(selected).toHaveLength(2000)
        expect(selected[0].symbol).toBe("T0")
        expect(selected.at(-1)?.symbol).toBe("T1999")
        expect(() => screenerCohort([...candidates, candidates[0]])).toThrow(/duplicate/)
        expect(() => screenerCohort(candidates.slice(1))).toThrow(/exactly/)
    })

    it("resumes legacy SEC references with non-integral issued share counts", () => {
        const row = recoverScreenerShareCount({ ...reference, sharesOutstanding: 500_000_000.4,
            capInitialized: true, fundamentalsDay: "2027-01-31" })
        expect(row).toMatchObject({ symbol: "TEST", sharesOutstanding: null, sharesAsOf: null,
            capInitialized: false, fundamentalsDay: undefined })
    })

    it("keeps a fund constituent whose share count and earnings data are still missing", () => {
        const row = screenerRow({ ...reference, sharesOutstanding: null, sharesAsOf: null, epsTtmUsd: null }, {
            latestTrade: { t: new Date(now).toISOString(), p: 20 },
        }, undefined, session, now)
        expect(row).toMatchObject({ fund: "IWB", fund_rank: 1, price_usd: 20, market_cap_usd: null,
            market_cap_uses_live_price: false, eps_ttm_usd: null, pe_ttm: null })
    })

    it("doesn't read or publish outside the core session, including a holiday and early close", async () => {
        expect(screenerSession(Date.parse("2026-12-25T16:00:00Z"))).toBeNull()
        expect(screenerSession(Date.parse("2026-12-24T18:00:00Z"))).toBeNull()
        expect(screenerSession(Date.parse("2026-12-24T17:55:00Z"))).not.toBeNull()
        const snapshots = vi.fn()
        const publish = vi.fn()
        expect(await refreshAlpacaScreener({ now: () => session.close, references: [],
            history: { day: session.day, rows: new Map() }, data: { snapshots }, publish })).toBe("closed")
        expect(snapshots).not.toHaveBeenCalled()
        expect(publish).not.toHaveBeenCalled()
    })

    it("publishes a complete cohort in five snapshot calls and skips a failed refresh", async () => {
        const references = cohortFixture()
        const baselines = screenerHistory(session.day, [bar("2027-02-25", 19, 500)])
        const history = { day: session.day, rows: new Map(references.map(row => [row.symbol, baselines])) }
        const snapshot = { latestTrade: { t: new Date(now).toISOString(), p: 20 } }
        const snapshots = vi.fn(async (symbols: string[]) => Object.fromEntries(symbols.map(symbol => [symbol, snapshot])))
        const publish = vi.fn(async () => true)
        const input = { references, history, data: { snapshots }, publish, now: () => now }
        expect(await refreshAlpacaScreener(input)).toBe("published")
        expect(snapshots).toHaveBeenCalledTimes(5)
        expect(publish).toHaveBeenCalledWith(session.day, new Date(now).toISOString(), expect.arrayContaining([
            expect.objectContaining({ symbol: "T1999", price_usd: 20 }),
        ]))
        publish.mockClear()
        snapshots.mockRejectedValueOnce(new Error("Alpaca unavailable"))
        await expect(refreshAlpacaScreener(input)).rejects.toThrow("Alpaca unavailable")
        expect(publish).not.toHaveBeenCalled()
    })

    it("uses the prior completed holiday-week session before the market opens", () => {
        const beforeOpen = Date.parse("2026-12-28T13:55:00Z")
        const completed = latestCompletedScreenerSession(beforeOpen)!
        expect(completed.day).toBe("2026-12-24")
        expect(new Date(completed.close).toISOString()).toBe("2026-12-24T18:00:00.000Z")
        const history = { ...screenerHistory(completed.day, [bar("2026-12-23", 19, 150)]),
            completedBar: bar(completed.day, 20, 180) }
        const row = screenerRow(reference, undefined, history, completed, beforeOpen, true)
        expect(row).toMatchObject({ price_usd: 20, volume: 180, trade_at: "2026-12-24T05:00:00.000Z" })
        expect(row.session_change_pct).toBeCloseTo(5.2632, 4)
    })

    it("assigns SEC work to the completed session across overnight retries and skips closed days", () => {
        expect(screenerFundamentalsSession(Date.parse("2026-12-24T20:00:00Z"))).toBe("2026-12-24")
        expect(screenerFundamentalsSession(Date.parse("2026-12-25T08:00:00Z"))).toBe("2026-12-24")
        expect(screenerFundamentalsSession(Date.parse("2026-12-25T22:00:00Z"))).toBeNull()
        expect(screenerFundamentalsSession(Date.parse("2026-12-26T08:00:00Z"))).toBeNull()
        expect(screenerFundamentalsSession(Date.parse("2026-12-28T08:00:00Z"))).toBeNull()
        expect(screenerFundamentalsSession(Date.parse("2027-02-27T08:00:00Z"))).toBe("2027-02-26")
        expect(screenerFundamentalsSession(Date.parse("2027-02-27T22:00:00Z"))).toBeNull()
    })

    it("ranks a shortened week using all completed sessions and the previous week's close", () => {
        const bars = [
            bar("2026-12-18", 100, 800), bar("2026-12-21", 104, 10),
            bar("2026-12-22", 105, 20), bar("2026-12-23", 103, 30), bar("2026-12-24", 106, 40),
        ]
        const result = screenerWeek("2026-12-24", bars)!
        expect(result).toMatchObject({ price: 106, volume: 100 })
        expect(result.changePct).toBeCloseTo(6)
        expect(screenerWeek("2026-12-24", bars.filter(row => row.v !== 20))).toBeUndefined()
        expect(isCompletedScreenerWeek("2026-12-24", Date.parse("2026-12-25T08:00:00Z"))).toBe(false)
        expect(isCompletedScreenerWeek("2026-12-24", Date.parse("2026-12-26T08:00:00Z"))).toBe(true)
    })

    it("requests the consolidated historical feed through the completed session close", async () => {
        const completed = latestCompletedScreenerSession(now)!
        const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ bars: {
            TEST: [bar(completed.day, 101, 1000)],
        } }))
        const data = alpacaScreenerData({ key: "fixture", secret: "fixture", feed: "sip", deadline: now + 60_000 },
            fetcher, () => now)
        const history = await data.history(["TEST"], completed, true)
        const request = new URL(String(fetcher.mock.calls[0][0]))
        expect(request.searchParams.get("feed")).toBe("sip")
        expect(request.searchParams.get("end")).toBe(new Date(completed.close).toISOString())
        expect(history.get("TEST")?.completedBar?.v).toBe(1000)
    })

    it("respects the Alpaca quota reset before retrying a 429", async () => {
        let current = now
        const sleep = vi.fn(async (delay: number) => { current += delay })
        const fetcher = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 429,
                headers: { "x-ratelimit-reset": String(now / 1000 + 4) } }))
            .mockResolvedValueOnce(Response.json({ TEST: {} }))
        const data = alpacaScreenerData({ key: "fixture", secret: "fixture", feed: "iex", deadline: now + 60_000 },
            fetcher, () => current, sleep)
        expect(await data.snapshots(["TEST"])).toEqual({ TEST: {} })
        expect(sleep).toHaveBeenCalledWith(4250)
        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(String(fetcher.mock.calls[0][0])).toBe("https://data.alpaca.markets/v2/stocks/snapshots?symbols=TEST&feed=iex")
    })

    it("stops instead of waiting past market close", async () => {
        const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
            status: 429, headers: { "retry-after": "60" },
        }))
        const sleep = vi.fn()
        const data = alpacaScreenerData({ key: "fixture", secret: "fixture", feed: "iex", deadline: now + 5_000 },
            fetcher, () => now, sleep)
        await expect(data.snapshots(["TEST"])).rejects.toThrow(/window ended/)
        expect(sleep).not.toHaveBeenCalled()
        expect(fetcher).toHaveBeenCalledTimes(1)
    })
})
