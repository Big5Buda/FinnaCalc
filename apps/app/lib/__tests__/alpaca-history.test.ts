import { describe, expect, it, vi } from "vitest"
import { DIRECT_PAPER_CREDENTIAL } from "../alpaca/config"
import { getPaperPortfolioHistory } from "../alpaca/history"
import { listPaperOrders } from "../alpaca/orders"
import { FakeAlpaca, MemoryAlpacaStore, makeDeps, request } from "./alpaca-fakes"

const owner = "paper-owner"
const accountId = "paper-account"
const route = "/api/alpaca/paper/history?range="

function fixture() {
    const store = new MemoryAlpacaStore()
    store.connections.set(owner + ":paper", {
        userId: owner, environment: "paper", attemptId: owner, attemptCreatedAt: 0,
        accountId, accountNumber: null, scope: DIRECT_PAPER_CREDENTIAL,
        tokenCiphertext: DIRECT_PAPER_CREDENTIAL, status: "active", lastFailureCode: null,
        lastFailureAt: null, lastVerifiedAt: null, connectedAt: new Date(0).toISOString(),
    })
    const deps = makeDeps(store, new FakeAlpaca(), {
        paperTestOwner: owner, directPaper: { accountId, keyId: "paper-test-key", secret: "paper-test-secret" },
    })
    const fetch = vi.fn<typeof deps.fetch>().mockImplementation(async () => Response.json([]))
    return { store, fetch, deps: { ...deps, fetch } }
}

describe("Paper portfolio equity history", () => {
    it.each([
        ["1D", "period=1D&timeframe=5Min&pnl_reset=no_reset"], ["1W", "period=7D&timeframe=15Min&pnl_reset=no_reset"],
        ["1M", "period=1M&timeframe=1D"], ["1Y", "period=1Y&timeframe=1D"],
        ["5Y", "period=5A&timeframe=1D"], ["ALL", "period=all"],
    ])("requests the fixed Paper window for %s and returns only observed points", async (range, query) => {
        const { fetch, deps } = fixture()
        fetch.mockResolvedValueOnce(Response.json({ timestamp: [100, 200, 300, 400], equity: [0, null, 425.13, -9.05] }))
        const response = await getPaperPortfolioHistory(request("GET", route + range, owner), deps)
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store, private")
        expect(await response.json()).toEqual({
            environment: "paper", accountId, range, points: [{ t: 100, c: 0 }, { t: 300, c: 425.13 }, { t: 400, c: -9.05 }],
        })
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(fetch).toHaveBeenCalledWith(
            "https://paper-api.alpaca.markets/v2/account/activities/FILL?direction=asc&page_size=1",
            expect.objectContaining({ method: "GET", redirect: "error" }),
        )
        expect(fetch).toHaveBeenCalledWith(
            "https://paper-api.alpaca.markets/v2/account/portfolio/history?" + query,
            expect.objectContaining({ method: "GET", redirect: "error" }),
        )
    })

    it("starts at the first fill and keeps reported equity and P&L paired by timestamp", async () => {
        const { fetch, deps } = fixture()
        fetch.mockResolvedValueOnce(Response.json({
            timestamp: [100, 200, 300, 400, 500],
            equity: [1000, 1000, 1012.50, 987.50, 1100],
            profit_loss: [0, 0, 12.50, -12.50, null],
            profit_loss_pct: [0, 0, 0.0125, -0.0125, null],
        })).mockResolvedValueOnce(Response.json([
            { activity_type: "FILL", transaction_time: new Date(200_000).toISOString() },
        ]))
        const response = await getPaperPortfolioHistory(request("GET", route + "ALL", owner), deps)
        expect(await response.json()).toMatchObject({
            points: [
                { t: 200, c: 1000, gain: 0, percent: 0 },
                { t: 300, c: 1012.50, gain: 12.50, percent: 1.25 },
                { t: 400, c: 987.50, gain: -12.50, percent: -1.25 },
                { t: 500, c: 1100 },
            ],
        })
    })

    it("pages actual partial fills in order without losing the fractional execution quantity", async () => {
        const { fetch, deps } = fixture()
        const fills = Array.from({ length: 100 }, (_, index) => ({
            activity_type: "FILL", id: `time::${index}`, symbol: "AAPL", side: "buy",
            qty: "0.125", price: "100.1234", transaction_time: new Date((index + 1) * 1000).toISOString(),
            type: "partial_fill",
        }))
        fetch.mockResolvedValueOnce(Response.json(fills)).mockResolvedValueOnce(Response.json([]))
        const path = "/api/alpaca/paper/history?view=fills"
        const first = await getPaperPortfolioHistory(request("GET", path, owner), deps)
        expect(await first.json()).toMatchObject({
            accountId, nextCursor: "time::99",
            fills: expect.arrayContaining([{ id: "time::0", time: 1, symbol: "AAPL", side: "buy", quantity: "0.125", price: "100.1234" }]),
        })
        const next = await getPaperPortfolioHistory(request("GET", path + "&cursor=time%3A%3A99", owner), deps)
        expect(await next.json()).toMatchObject({ fills: [], nextCursor: null })
        expect(fetch.mock.calls[1]?.[0]).toContain("page_token=time%3A%3A99")
        expect((await getPaperPortfolioHistory(request("GET", path, "other"), deps)).status).toBe(401)
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it("requests only three recent symbol orders and supports paging the full list", async () => {
        const { fetch, deps } = fixture()
        const orders = Array.from({ length: 100 }, (_, index) => ({
            id: `order-${index}`, client_order_id: `client-${index}`, symbol: "BRK.B", status: "expired",
        }))
        fetch.mockResolvedValueOnce(Response.json(orders.slice(0, 3)))
            .mockResolvedValueOnce(Response.json(orders)).mockResolvedValueOnce(Response.json([]))
        const path = "/api/alpaca/paper/orders?symbol=BRK.B"
        const recent = await listPaperOrders(request("GET", path + "&recent=true", owner), deps)
        const recentData = await recent.json()
        expect(recentData.orders).toHaveLength(3)
        expect(recentData.orders[0].status).toBe("expired")
        expect(recentData.nextCursor).toBeNull()
        expect(fetch.mock.calls[0]?.[0]).toContain("limit=3&direction=desc&symbols=BRK.B")
        const page = await listPaperOrders(request("GET", path, owner), deps)
        expect(await page.json()).toMatchObject({ nextCursor: "order-99" })
        const next = await listPaperOrders(request("GET", path + "&before=order-99", owner), deps)
        expect(await next.json()).toMatchObject({ orders: [], nextCursor: null })
        expect(fetch.mock.calls[2]?.[0]).toContain("before_order_id=order-99")
    })

    it("pages account-wide transactions without filtering down to a holding", async () => {
        const { fetch, deps } = fixture()
        const orders = Array.from({ length: 100 }, (_, index) => ({
            id: `account-order-${index}`, client_order_id: `client-${index}`,
            symbol: index % 2 === 0 ? "AAPL" : "MSFT", status: "filled",
        }))
        fetch.mockResolvedValueOnce(Response.json(orders))
            .mockResolvedValueOnce(Response.json([{ id: "older", client_order_id: "old-client", symbol: "SOLD", status: "filled" }]))
        const path = "/api/alpaca/paper/orders?history=true"
        const page = await listPaperOrders(request("GET", path, owner), deps)
        const payload = await page.json()
        expect(payload.nextCursor).toBe("account-order-99")
        expect(new Set(payload.orders.map((order: {symbol: string}) => order.symbol))).toEqual(new Set(["AAPL", "MSFT"]))
        const next = await listPaperOrders(request("GET", path + "&before=account-order-99", owner), deps)
        expect(await next.json()).toMatchObject({ orders: [{ symbol: "SOLD" }], nextCursor: null })
        expect(fetch.mock.calls[1]?.[0]).toContain("before_order_id=account-order-99")
        expect(fetch.mock.calls.every(([url]) => !String(url).includes("symbols="))).toBe(true)
    })

    it("rejects other owners, missing preview configuration, invalid ranges and missing connections before a provider read", async () => {
        const { store, fetch, deps } = fixture()
        expect((await getPaperPortfolioHistory(request("GET", route + "1M", "other"), deps)).status).toBe(401)
        expect((await getPaperPortfolioHistory(request("GET", route + "1M", owner), { ...deps, paperTestOwner: undefined })).status).toBe(503)
        expect((await getPaperPortfolioHistory(request("GET", route + "1M%26period=all", owner), deps)).status).toBe(400)
        store.connections.clear()
        expect((await getPaperPortfolioHistory(request("GET", route + "1M", owner), deps)).status).toBe(404)
        expect(fetch).not.toHaveBeenCalled()
    })

    it.each([
        null,
        { timestamp: [100, 200], equity: [10] },
        { timestamp: [200, 100], equity: [10, 20] },
        { timestamp: [100], equity: ["10"] },
    ])("rejects malformed history without returning partial data (%j)", async (payload) => {
        const { fetch, deps } = fixture()
        fetch.mockResolvedValueOnce(Response.json(payload))
        expect((await getPaperPortfolioHistory(request("GET", route + "1M", owner), deps)).status).toBe(502)
    })

    it("returns an empty chart for a valid window without any reported equity", async () => {
        const { fetch, deps } = fixture()
        fetch.mockResolvedValueOnce(Response.json({ timestamp: [100], equity: [null] }))
        const response = await getPaperPortfolioHistory(request("GET", route + "1D", owner), deps)
        expect(await response.json()).toMatchObject({ points: [] })
    })

    it("surfaces a reconnect when Paper rejects the credential", async () => {
        const { fetch, deps } = fixture()
        fetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
        expect((await getPaperPortfolioHistory(request("GET", route + "1M", owner), deps)).status).toBe(409)
    })
})
