import { describe, expect, test, vi } from "vitest"
import { FinazonMarket, finazonBars, finazonListings, finazonObservation, finazonQuoteTTL } from "../market-provider/finazon"
import { MarketAcquisition, MarketUnavailable } from "../market-provider/acquisition"
import { previewQuotes } from "../market-provider/market-wire"

const now = Date.parse("2026-11-17T16:00:00Z")
const snapshot = { lt: { p: "105", tm: now - 2000 }, p1d: { c: "100" }, "1d": { v: "1234" } }
const observation = finazonObservation(snapshot, now)!

describe("market providers", () => {
    test("maps dated quotes without inventing opens, moves or volume", async () => {
        expect(observation).toMatchObject({ price: 105, previousClose: 100, open: null, volume: 1234 })
        expect(finazonObservation({ lt: { p: "105" }, p1d: { c: "100" } }, now)).toBeNull()
        const provider = { observation: async () => observation, candles: async () => [] }
        expect(await previewQuotes(provider, new URLSearchParams({ symbols: "X,X", names: "0" }), now))
            .toEqual({ stats: [{ symbol: "X", name: null, price: 105, change: 5, changePct: 5 }] })
        expect(await previewQuotes({ ...provider, observation: async () => ({ ...observation, previousClose: null }) },
            new URLSearchParams({ symbols: "X" }), now)).toEqual({ stats: [] })
        expect(await previewQuotes(provider, new URLSearchParams({ symbols: "X" }), now + 8 * 86400_000))
            .toEqual({ stats: [] })
    })

    test("maps stock and ETF listings without treating invalid or foreign records as matches", () => {
        expect(finazonListings({ data: [
            { ticker: "brk.b", currency: "USD", asset_type: "COMMON_STOCK", security: "Berkshire", mic: "xnys" },
            { ticker: "VOO", currency: "USD", asset_type: "ETF", security: "Vanguard ETF", mic: "arcx" },
            { ticker: "RY", currency: "CAD", asset_type: "COMMON_STOCK", security: "Royal Bank", mic: "xtse" },
        ] })).toEqual([{ symbol: "BRK.B", name: "Berkshire", assetType: "COMMON_STOCK", exchange: "XNYS" },
            { symbol: "VOO", name: "Vanguard ETF", assetType: "ETF", exchange: "ARCX" }])
        expect(finazonQuoteTTL(now)).toBeLessThan(finazonQuoteTTL(Date.parse("2026-11-21T16:00:00Z")))
    })

    test("maps candles with exact timestamp units and distinct split/total-return cache keys", async () => {
        const t = now / 1000 - 60
        const data = { data: [{ t, o: 4, h: 7, l: 2, c: 5, v: 15 }, { t: t + 1, o: 4, h: 7, l: 2, c: 5 }] }
        expect(finazonBars(data, now)).toEqual([{ t: new Date(t * 1000).toISOString(), o: 4, h: 7, l: 2, c: 5, v: 15 }])
        const rpc = vi.fn(async (name: string) => name === "market_acquire" ? { status: "claimed" } : true)
        const fetcher = vi.fn(async (_url: string, _options: RequestInit) => Response.json(data))
        const env = { FINAZON_MARKET_ENABLED: "1", FINAZON_API_KEY: "fixture", FINAZON_CACHE_RETENTION_SECONDS: "60" }
        const provider = new FinazonMarket(new MarketAcquisition(rpc, env), fetcher as typeof fetch, env, () => now)
        await provider.candles(" AAPL ", "5Min", new Date(now - 120_000), 10, "split")
        await provider.candles("AAPL", "5Min", new Date(now - 120_000), 10, "all")
        expect(fetcher.mock.calls.map(([url]) => new URL(url).searchParams.get("adjust"))).toEqual(["splits", "all"])
        expect(fetcher.mock.calls[0][0]).not.toContain("fixture")
        expect(rpc.mock.calls.filter(([name]) => name === "market_acquire")).toHaveLength(2)
    })

    test("coalesces exact concurrent work, fails closed without the shared cache, and records cooldown", async () => {
        const rpc = vi.fn(async (name: string, _args: Record<string, unknown>) =>
            name === "market_acquire" ? { status: "claimed" } : true)
        const acq = new MarketAcquisition(rpc, { FINAZON_CACHE_RETENTION_SECONDS: "0" })
        const load = vi.fn(async () => ({ value: { data: snapshot } }))
        const a = new URLSearchParams("ticker=X")
        await expect(Promise.all(Array.from({ length: 50 }, () => acq.get("ticker_snapshot", a, 60, load))))
            .resolves.toHaveLength(50)
        expect(load).toHaveBeenCalledTimes(1)
        expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_value: null, p_ttl: 0 })
        await expect(new MarketAcquisition(null, {}).get("ticker_snapshot", a, 60, load)).rejects.toMatchObject({ reason: "configuration" })
        await expect(acq.get("ticker_snapshot", a, 60, async () => { throw new MarketUnavailable("capacity", 72) })).rejects.toThrow()
        expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_cooldown: 72 })
    })

    test("records a Finazon Retry-After without replacing it with a local minute", async () => {
        const rpc = vi.fn(async (name: string, _args: Record<string, unknown>) =>
            name === "market_acquire" ? { status: "claimed" } : true)
        const env = { FINAZON_API_KEY: "fixture" }
        const fetcher = vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "12" } }))
        const provider = new FinazonMarket(new MarketAcquisition(rpc, env), fetcher as typeof fetch, env, () => now)
        vi.spyOn(console, "warn").mockImplementationOnce(() => undefined)
        await expect(provider.displayPrice("AAPL")).rejects.toMatchObject({ reason: "capacity", cooldown: 12 })
        expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_cooldown: 12 })
        expect(fetcher).toHaveBeenCalledTimes(1)
    })

})
