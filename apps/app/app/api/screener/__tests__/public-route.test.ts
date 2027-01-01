import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { NextRequest } from "next/server"

const { cachedHistory, history } = vi.hoisted(() => ({ cachedHistory: vi.fn(), history: vi.fn() }))
vi.mock("next/server", () => ({ NextResponse: Response }))
vi.mock("next/cache", () => ({ unstable_cache: (load: () => unknown) => load }))
vi.mock("@/lib/market-provider/production", () => ({ productionMarket: () => ({ cachedHistory, history }) }))
vi.mock("@/lib/market-provider/acquisition", async importOriginal => ({
    ...await importOriginal<typeof import("@/lib/market-provider/acquisition")>(),
    marketDatabase: () => null,
}))
import { GET } from "../route"

function request(query: string, signedIn = false) {
    return { nextUrl: new URL("https://finnacalc.com/api/screener?" + query),
        headers: new Headers(signedIn ? { Authorization: "Bearer example" } : {}) } as NextRequest
}

function reading(price: number, previous: number, volume: number) {
    return { series: [
        { t: "2026-12-29T00:00:00Z", c: previous, v: 100 },
        { t: "2026-12-30T00:00:00Z", c: previous, v: 200 },
        { t: "2026-12-31T00:00:00Z", c: price, v: volume },
    ] }
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2027-01-01T18:00:00Z"))
    cachedHistory.mockImplementation(async (symbols: string[]) => symbols.map(symbol => {
        if (symbol === "AAPL") return reading(120, 110, 300)
        if (symbol === "MSFT") return reading(250, 260, 400)
        return reading(40, 41, 100)
    }))
    history.mockResolvedValue({ series: [] })
})
afterEach(() => vi.useRealTimers())

it("screens the broader public catalogue with identical results for signed-in and anonymous requests", async () => {
    const query = "priceMoreThan=100&sort=volume&dir=desc"
    const response = await GET(request(query))
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.rows.map((row: { symbol: string }) => row.symbol)).toEqual(["MSFT", "AAPL"])
    expect(data.universeSize).toBeGreaterThan(60)
    expect(data.asOf).toBe("2026-12-31T21:00:00.000Z")
    expect(await (await GET(request(query, true))).json()).toEqual(data)
})

it("filters gainers and calculates relative volume from prior sessions only", async () => {
    const data = await (await GET(request("preset=gainers&relVolumeMoreThan=1.9"))).json()
    expect(data.rows).toMatchObject([{ symbol: "AAPL", relVolume: 2 }])
    expect(await (await GET(request("preset=gainers&relVolumeMoreThan=2.1"))).json()).toMatchObject({ rows: [] })
})

it("recovers a cold public history cache through the public history source", async () => {
    cachedHistory.mockImplementationOnce(async (symbols: string[]) => symbols.map(() => null))
    history.mockResolvedValueOnce(reading(300, 250, 800)).mockResolvedValue(reading(40, 41, 100))
    const response = await GET(request("sort=price&dir=desc&limit=1"))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ rows: [{ price: 300 }] })
})

it("reports an actual outage when public data cannot cover the catalogue", async () => {
    cachedHistory.mockImplementationOnce(async (symbols: string[]) => symbols.map(() => null))
    history.mockResolvedValue({ series: [] })
    expect((await GET(request(""))).status).toBe(503)
})
