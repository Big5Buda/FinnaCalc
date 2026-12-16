import { NextRequest } from "next/server"
import { GET as search } from "../../app/api/stock-search/route"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { secJson } from "../sec"
import { filingTickers, tickerForFilingPosition } from "../investing/filing-tickers"

vi.mock("../sec", () => ({ secJson: vi.fn() }))

const position = (name: string) => ({ name, titleOfClass: "COM", ordinaryShares: true })

describe("13F ticker resolution", () => {
    beforeEach(() => {
        vi.resetAllMocks()
        vi.mocked(secJson).mockResolvedValue({ status: "ok", data: {
            fields: ["cik", "name", "ticker", "exchange"],
            data: [
                [1, "APPLE INC", "AAPL", "Nasdaq"],
                [2, "ALPHABET INC", "GOOG", "Nasdaq"],
                [2, "ALPHABET INC", "GOOGL", "Nasdaq"],
                [3, "UNLISTED CORP", "UNLS", null],
                [4, "DUPLICATE INC", "DUP", "NYSE"],
            ],
        }})
    })

    it("requires an exact issuer, one ordinary position, and a verified exchange listing", async () => {
        const apple = position("APPLE INC.")
        const multiClass = position("ALPHABET INC")
        const unlisted = position("UNLISTED CORPORATION")
        const duplicate = position("DUPLICATE INC")
        const matches = await filingTickers([apple, multiClass, unlisted, duplicate, duplicate])
        expect(tickerForFilingPosition(apple, matches)).toBe("AAPL")
        for (const other of [multiClass, unlisted, duplicate, { ...apple, ordinaryShares: false },
            { ...apple, titleOfClass: "PREFERRED STOCK" }]) {
            expect(tickerForFilingPosition(other, matches)).toBeNull()
        }
    })

    it("uses a verified CUSIP to distinguish Alphabet share classes and keeps options unlinked", async () => {
        vi.mocked(secJson).mockResolvedValue({ status: "ok", data: {
            fields: ["cik", "name", "ticker", "exchange"],
            data: [[1652044, "Alphabet Inc.", "GOOG", "Nasdaq"], [1652044, "Alphabet Inc.", "GOOGL", "Nasdaq"]],
        }})
        const a = { ...position("ALPHABET INC"), cusip: "02079K305", titleOfClass: "CAP STK CL A" }
        const c = { ...a, cusip: "02079K107", titleOfClass: "CAP STK CL C" }
        const tickers = await filingTickers([a, c])
        expect(tickerForFilingPosition(a, tickers)).toBe("GOOGL")
        expect(tickerForFilingPosition(c, tickers)).toBe("GOOG")
        expect(tickerForFilingPosition({ ...a, ordinaryShares: false }, tickers)).toBeNull()
        expect(tickerForFilingPosition({ ...a, cusip: "02079K999" }, tickers)).toBeNull()
    })

    it("keeps the filing readable when listing data is unavailable", async () => {
        vi.mocked(secJson).mockResolvedValue({ status: "unavailable", reason: "unavailable" })
        expect(await filingTickers([position("APPLE INC")])).toEqual(new Map())
    })
})

describe("listed filing symbols", () => {
    it("returns explicit listing evidence for requested securities on supported exchanges", async () => {
        vi.mocked(secJson).mockResolvedValue({ status: "ok", data: {
            fields: ["cik", "name", "ticker", "exchange"],
            data: [
                [1, "Apple Inc.", "AAPL", "Nasdaq"],
                [2, "OTC issuer", "OTCX", "OTC"],
                [3, "Unrequested", "MSFT", "Nasdaq"],
                [4, "SPDR S&P 500 ETF TRUST", "SPY", "NYSE"],
            ],
        }})
        const response = await search(new NextRequest("https://example.test/api/stock-search?listedSymbols=AAPL,OTCX,SPY"))
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual([{
            "1. symbol": "AAPL", "2. name": "Apple Inc.", "4. region": "United States", verifiedListing: true,
        }, {
            "1. symbol": "SPY", "2. name": "SPDR S&P 500 ETF TRUST", "4. region": "United States", verifiedListing: true,
        }])
    })

    it("rejects invalid ticker batches before consulting the reference feed", async () => {
        vi.mocked(secJson).mockClear()
        const response = await search(new NextRequest("https://example.test/api/stock-search?listedSymbols=AAPL,"))
        expect(response.status).toBe(400)
        expect(secJson).not.toHaveBeenCalled()
    })
})
