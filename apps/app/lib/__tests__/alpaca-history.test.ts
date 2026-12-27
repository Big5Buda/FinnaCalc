import { describe, expect, it, vi } from "vitest"
import { DIRECT_PAPER_CREDENTIAL } from "../alpaca/config"
import { getPaperPortfolioHistory } from "../alpaca/history"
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
