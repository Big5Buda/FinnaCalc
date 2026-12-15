import { NextRequest } from "next/server"
import { GET as search } from "../../app/api/stock-search/route"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { secJson } from "../sec"
import { marketReference } from "../market-provider/production"
import { filingTickers, tickerForFilingPosition } from "../investing/filing-tickers"

vi.mock("../sec", () => ({ secJson: vi.fn() }))
vi.mock("../market-provider/production", () => ({ marketReference: vi.fn() }))

const position = (name: string) => ({ name, titleOfClass: "COM", ordinaryShares: true })

describe("13F ticker resolution", () => {
    beforeEach(() => {
        vi.resetAllMocks()
        vi.mocked(secJson).mockResolvedValue({ status: "ok", data: {
            0: { title: "APPLE INC", ticker: "AAPL", cik_str: 1 },
            1: { title: "ALPHABET INC", ticker: "GOOG", cik_str: 2 },
            2: { title: "ALPHABET INC", ticker: "GOOGL", cik_str: 2 },
            3: { title: "UNLISTED CORP", ticker: "UNLS", cik_str: 3 },
            4: { title: "DUPLICATE INC", ticker: "DUP", cik_str: 4 },
        }})
        vi.mocked(marketReference).mockResolvedValue([
            { name: "Apple Inc.", symbol: "AAPL", exchange: "XNAS", assetType: "stock" },
        ])
    })

    it("requires an exact issuer, one ordinary position, and a verified exchange listing", async () => {
        const apple = position("APPLE INC.")
        const multiClass = position("ALPHABET INC")
        const unlisted = position("UNLISTED CORPORATION")
        const duplicate = position("DUPLICATE INC")
        const matches = await filingTickers([apple, multiClass, unlisted, duplicate, duplicate])
        expect(marketReference).toHaveBeenCalledWith(["AAPL", "UNLS"])
        expect(tickerForFilingPosition(apple, matches)).toBe("AAPL")
        for (const other of [multiClass, unlisted, duplicate, { ...apple, ordinaryShares: false },
            { ...apple, titleOfClass: "PREFERRED STOCK" }]) {
            expect(tickerForFilingPosition(other, matches)).toBeNull()
        }
    })

    it("keeps the filing readable when listing data is unavailable", async () => {
        vi.mocked(marketReference).mockRejectedValue(new Error("unavailable"))
        expect(await filingTickers([position("APPLE INC")])).toEqual(new Map())
    })
})

describe("listed filing symbols", () => {
    it("returns explicit listing evidence for requested securities on supported exchanges", async () => {
        vi.mocked(marketReference).mockResolvedValue([
            { name: "Apple Inc.", symbol: "AAPL", exchange: "XNAS", assetType: "COMMON_STOCK" },
            { name: "OTC issuer", symbol: "OTCX", exchange: "PINX", assetType: "COMMON_STOCK" },
            { name: "Unrequested", symbol: "MSFT", exchange: "XNAS", assetType: "COMMON_STOCK" },
        ])
        const response = await search(new NextRequest("https://example.test/api/stock-search?listedSymbols=AAPL,OTCX"))
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual([{
            "1. symbol": "AAPL", "2. name": "Apple Inc.", "4. region": "United States", verifiedListing: true,
        }])
    })

    it("rejects invalid ticker batches before consulting the reference feed", async () => {
        vi.mocked(marketReference).mockClear()
        const response = await search(new NextRequest("https://example.test/api/stock-search?listedSymbols=AAPL,"))
        expect(response.status).toBe(400)
        expect(marketReference).not.toHaveBeenCalled()
    })
})
