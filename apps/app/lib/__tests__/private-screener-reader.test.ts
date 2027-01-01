import { afterEach, describe, expect, it, vi } from "vitest"
const { verifyUser, from } = vi.hoisted(() => ({ verifyUser: vi.fn(), from: vi.fn() }))
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ from }) }))
vi.mock("../alpaca/deps", () => ({
    defaultAlpacaDeps: () => ({ config: {}, verifyUser }),
    json: (data: unknown) => Response.json(data),
    failure: (status: number, error: string) => Response.json({ error }, { status }),
}))
import { isCurrentMoverSnapshot, privateMarketMovers, readPrivateScreener, readPublicMarketMovers, screenPrivateRows } from "../market-provider/private-screener-reader"

const prototype = { symbol: "BBB", market_cap_category: "large", price_usd: 125, volume: 500,
    session_change_pct: 2, change_pct_1m: 10, change_pct_6m: -10,
    relative_volume_1m: 2, relative_volume_6m: 0.5, eps_ttm_usd: 4, pe_ttm: 31.25 }
const rows = [
    prototype,
    { ...prototype, symbol: "AAA", price_usd: 100, eps_ttm_usd: -1, pe_ttm: null },
    { ...prototype, symbol: "CCC", market_cap_category: "mid", price_usd: 150, session_change_pct: -3 },
    { ...prototype, symbol: "DDD", market_cap_category: "small", price_usd: null },
]

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.resetAllMocks()
})

describe("private Russell Screener reader", () => {
    it("leaves screening idle without criteria and combines caps with inclusive price ranges", () => {
        expect(screenPrivateRows(rows, new URLSearchParams())).toEqual([])
        expect(screenPrivateRows(rows, new URLSearchParams("cap=large&priceMoreThan=100&priceLowerThan=150"))
            .map(row => row.symbol)).toEqual(["AAA", "BBB"])
        expect(screenPrivateRows(rows, new URLSearchParams("priceMoreThan=150")).map(row => row.symbol)).toEqual(["CCC"])
        expect(screenPrivateRows(rows, new URLSearchParams("cap=small"))[0].price).toBeNull()
    })

    it("honors independent lookbacks and screening by negative EPS", () => {
        expect(screenPrivateRows(rows, new URLSearchParams("changeMoreThan=1&changePeriod=6m"))).toEqual([])
        expect(screenPrivateRows(rows, new URLSearchParams("relVolumeMoreThan=1&relativeVolumePeriod=6m"))).toEqual([])
        expect(screenPrivateRows(rows, new URLSearchParams("epsLowerThan=0")).map(row => row.symbol)).toEqual(["AAA"])
        expect(screenPrivateRows(rows, new URLSearchParams("peLowerThan=50")).map(row => row.symbol)).not.toContain("AAA")
    })

    it("uses only session moves for signed Market Movers ranks and omits unpriced tickers", () => {
        const movers = privateMarketMovers(rows)
        expect(movers.gainers.map(row => row.symbol)).toEqual(["AAA", "BBB"])
        expect(movers.losers.map(row => row.symbol)).toEqual(["CCC"])
        expect(movers.mostActive).toHaveLength(3)
    })

    it("accepts the latest session on a holiday and switches away from a stalled daily snapshot", () => {
        const thursday = { session_date: "2026-12-24", as_of: "2026-12-24T17:45:00Z" }
        expect(isCurrentMoverSnapshot(thursday, Date.parse("2026-12-25T17:00:00Z"))).toBe(true)
        expect(isCurrentMoverSnapshot(thursday, Date.parse("2026-12-28T14:40:00Z"))).toBe(true)
        expect(isCurrentMoverSnapshot(thursday, Date.parse("2026-12-28T15:30:00Z"))).toBe(false)
        expect(isCurrentMoverSnapshot({ ...thursday, as_of: "2026-12-24T15:00:00Z" },
            Date.parse("2026-12-25T17:00:00Z"))).toBe(false)
        const monday = { session_date: "2026-12-28", as_of: "2026-12-28T15:15:00Z" }
        expect(isCurrentMoverSnapshot(monday, Date.parse("2026-12-28T15:30:00Z"))).toBe(true)
        expect(isCurrentMoverSnapshot(monday, Date.parse("2026-12-28T16:00:00Z"))).toBe(false)
    })

    it("reads completed SIP only for the owner Screener and uses weekly movers when the daily source fails", async () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-12-28T15:30:00Z"))
        vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://kesloqtidckaanjtrzmb.supabase.co")
        vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-service-role")
        verifyUser.mockResolvedValue("owner")
        const weekly = Array.from({ length: 6 }, (_, i) => ({
            symbol: `T${i}`, price_usd: 10, volume: 100 + i, session_change_pct: i - 2.5,
        }))
        const daily = { session_date: "2026-12-24", as_of: "2026-12-24T18:00:00Z",
            payload: Array.from({ length: 2000 }, (_, i) => ({ ...prototype, symbol: `T${i}`, volume: 2_000_000 })) }
        const eq = vi.fn((_field, kind) => ({
            maybeSingle: async () => ({ data: kind === "daily" ? daily : { ...daily, payload: weekly } }),
        }))
        from.mockImplementation(table => ({
            select: () => table === "alpaca_screener_completed" ? { eq } : {
                single: async () => ({ data: null, error: "feed unavailable" }),
            },
        }))

        const dailyResults = await readPrivateScreener(
            new Request("https://owner.test?snapshot=completed&cap=large&sort=symbol&dir=asc"), false,
        )
        expect(dailyResults.status).toBe(200)
        const screening = await dailyResults.json()
        expect(screening).toMatchObject({ volumeBasis: "completed-sip", universeSize: 2000 })
        expect(screening.rows).toHaveLength(2000)
        expect(screening.rows[0]).toMatchObject({ symbol: "T0", volume: 2_000_000 })
        const fallback = await readPrivateScreener(new Request("https://owner.test"), true)
        expect(fallback.status).toBe(200)
        const response = await fallback.json()
        expect(response.scope.provider).toBe("alpaca-sip-weekly")
        expect(response.gainers.map((row: { symbol: string }) => row.symbol)).toEqual(["T5", "T4", "T3"])
        expect(response.losers.map((row: { symbol: string }) => row.symbol)).toEqual(["T0", "T1", "T2"])
        expect(response.mostActive).toHaveLength(3)
    })

    it("publishes only three ranked lists from the approved preview, without guest access to the screener", async () => {
        const req = new Request("https://alpaca-paper-test.finnacalc.com/api/alpaca/paper/public-market-movers?snapshot=completed")
        vi.stubEnv("VERCEL_ENV", "production")
        vi.stubEnv("VERCEL_GIT_COMMIT_REF", "codex/alpaca-paper-testing")
        vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://kesloqtidckaanjtrzmb.supabase.co")
        vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-service-role")
        expect((await readPublicMarketMovers(req)).status).toBe(503)
        expect(from).not.toHaveBeenCalled()

        vi.stubEnv("VERCEL_ENV", "preview")
        expect((await readPublicMarketMovers(new Request("https://www.finnacalc.com"))).status).toBe(503)
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2027-01-01T15:30:00Z"))
        const weekly = { session_date: "2026-12-31", as_of: "2026-12-31T21:00:00Z",
            payload: Array.from({ length: 6 }, (_, i) => ({
                ...prototype, symbol: `T${i}`, session_change_pct: i - 2.5,
            })) }
        from.mockImplementation(table => ({
            select: () => table === "alpaca_screener_completed"
                ? { eq: () => ({ maybeSingle: async () => ({ data: weekly }) }) }
                : { single: async () => ({ error: "live snapshot unavailable" }) },
        }))
        const response = await readPublicMarketMovers(req)
        expect(response.status).toBe(200)
        const rankings = await response.json()
        expect(Object.keys(rankings).sort()).toEqual(["asOf", "delayMinutes", "gainers", "losers", "mostActive", "scope", "session", "sessionDate"])
        expect(rankings.gainers.map((row: { symbol: string }) => row.symbol)).toEqual(["T5", "T4", "T3"])
        expect(rankings.losers).toHaveLength(3)
        expect(rankings.mostActive).toHaveLength(3)
        expect(rankings.scope.symbols).toBeUndefined()
        expect(rankings.gainers[0].eps_ttm_usd).toBeUndefined()
        expect(verifyUser).not.toHaveBeenCalled()
        expect((await readPrivateScreener(req, false)).status).toBe(401)
    })

    it("requires the verified owner before reading the live data", async () => {
        expect((await readPrivateScreener(new Request("https://owner.test?snapshot=completed"), false)).status).toBe(401)
        expect((await readPrivateScreener(new Request("https://owner.test"), true)).status).toBe(401)
        expect(from).not.toHaveBeenCalled()
    })
})
