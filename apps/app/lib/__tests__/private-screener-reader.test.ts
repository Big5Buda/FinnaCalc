import { describe, expect, it, vi } from "vitest"
vi.mock("../alpaca/deps", () => ({
    defaultAlpacaDeps: () => ({ config: {}, verifyUser: async () => null }),
    failure: (status: number, error: string) => Response.json({ error }, { status }),
}))
import { privateMarketMovers, readPrivateScreener, screenPrivateRows } from "../market-provider/private-screener-reader"

const prototype = { symbol: "BBB", market_cap_category: "large", price_usd: 125, volume: 500,
    session_change_pct: 2, change_pct_1m: 10, change_pct_6m: -10,
    relative_volume_1m: 2, relative_volume_6m: 0.5, eps_ttm_usd: 4, pe_ttm: 31.25 }
const rows = [
    prototype,
    { ...prototype, symbol: "AAA", price_usd: 100, eps_ttm_usd: -1, pe_ttm: null },
    { ...prototype, symbol: "CCC", market_cap_category: "mid", price_usd: 150, session_change_pct: -3 },
    { ...prototype, symbol: "DDD", market_cap_category: "small", price_usd: null },
]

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

    it("requires the verified owner before reading the live data", async () => {
        expect((await readPrivateScreener(new Request("https://owner.test"), false)).status).toBe(401)
    })
})
