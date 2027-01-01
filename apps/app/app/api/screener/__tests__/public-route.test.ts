import { beforeEach, expect, it, vi } from "vitest"
import type { NextRequest } from "next/server"

const { fetchQuotes, cachedDaily, publicMarketMoverLists } = vi.hoisted(() => ({
    fetchQuotes: vi.fn(), cachedDaily: vi.fn(), publicMarketMoverLists: vi.fn(),
}))
vi.mock("next/server", () => ({ NextResponse: Response }))
vi.mock("@/lib/quotes", () => ({ fetchQuotes }))
vi.mock("@/lib/market-provider/production", () => ({ productionMarket: () => ({ cachedDaily }) }))
vi.mock("@/lib/market-provider/public-market-movers", () => ({ publicMarketMoverLists }))
vi.mock("@/lib/investing/names", () => ({ companyNames: async () => ({}) }))
import { GET } from "../route"

function request(query: string) {
    return { nextUrl: new URL("https://finnacalc.com/api/screener?" + query) } as NextRequest
}

function quote(price: number, changePct: number, volume: number, isStale = false) {
    return { price, changePct, change: null, isStale, asOf: "2026-12-31T21:00:00Z",
        reading: { observation: { volume, high: null, low: null, previousClose: null } } }
}

beforeEach(() => {
    cachedDaily.mockImplementation(async (symbols: string[]) => symbols.map(() => null))
    const available = new Map([
        ["AAPL", quote(120, 2, 300)],
        ["MSFT", quote(250, -3, 400)],
        ["NVDA", quote(95, 10, 800, true)],
    ])
    fetchQuotes.mockImplementation(async (symbols: string[]) => ({
        quotes: new Map([...available].filter(([symbol]) => symbols.includes(symbol))),
        listings: new Map(),
    }))
})

it("screens real public catalogue data without user identity and excludes stale quotes", async () => {
    const response = await GET(request("priceMoreThan=100&sort=volume&dir=desc"))
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.rows.map((row: { symbol: string }) => row.symbol)).toEqual(["MSFT", "AAPL"])
    expect(data.universeSize).toBe(2)
    expect(data.asOf).toBe("2026-12-31T21:00:00Z")
    expect(fetchQuotes).toHaveBeenCalledWith(expect.arrayContaining(["AAPL", "MSFT"]), "none")
})

it("filters gainers and treats missing relative volume as unknown", async () => {
    const gainers = await (await GET(request("preset=gainers"))).json()
    expect(gainers.rows.map((row: { symbol: string }) => row.symbol)).toEqual(["AAPL"])
    const volume = await (await GET(request("relVolumeMoreThan=1"))).json()
    expect(volume.rows).toEqual([])
})

it("can screen published Market Movers during a public quote outage", async () => {
    fetchQuotes.mockResolvedValue({ quotes: new Map(), listings: new Map() })
    const winner = { symbol: "UP", name: "Up", price: 10, volume: 400, changePct: 3 }
    const loser = { symbol: "DOWN", name: "Down", price: 20, volume: 800, changePct: -2 }
    publicMarketMoverLists.mockResolvedValue({ asOf: "2026-12-31T21:00:00Z",
        mostActive: [loser], gainers: [winner], losers: [loser] })
    const response = await GET(request("priceLowerThan=15"))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
        universeSize: 2, asOf: "2026-12-31T21:00:00Z",
        universeLabel: "Published Market Movers while public quotes are unavailable",
        rows: [{ symbol: "UP", relVolume: null }],
    })
})
