import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const durable = vi.hoisted(() => new Map<string, unknown>())
vi.mock("next/cache", () => ({
    unstable_cache: (load: () => Promise<unknown>, key: string[]) => async () => {
        const cacheKey = load.toString() + JSON.stringify(key)
        if (durable.has(cacheKey)) return durable.get(cacheKey)
        const value = await load()
        durable.set(cacheKey, value)
        return value
    },
}))

const NOW = Date.parse("2026-11-11T16:30:00Z")
const symbols = (n: number) => Array.from({ length: n }, (_, i) => `S${String(i).padStart(3, "0")}`)
const request = (path: string) => new NextRequest(`https://fake.invalid${path}`)
let counts: { sec: number }
let failure: string | null

const factDoc={facts:{"us-gaap":{
    Assets:{units:{USD:[{val:100,end:"2025-12-31",form:"10-K"}]}},
    Revenues:{units:{USD:[{val:100,end:"2025-12-31",start:"2025-01-01",form:"10-K",filed:"2026-02-01"},{val:90,end:"2024-12-31",start:"2024-01-01",form:"10-K",filed:"2025-02-01"}]}},
    EarningsPerShareDiluted:{units:{"USD/shares":[{val:5.555,end:"2025-12-31",start:"2025-01-01",form:"10-K",filed:"2026-02-01"}]}},
    CommonStockDividendsPerShareDeclared:{units:{"USD/shares":[{val:1,end:"2025-12-31",start:"2025-01-01",form:"10-K",filed:"2026-02-01"}]}}
}}}

async function fakeFetch(input: string | URL | Request) {
    const url = new URL(input instanceof Request ? input.url : input)
    if (!url.hostname.endsWith(".sec.gov")) throw new Error(`Unexpected network destination ${url.hostname}`)
    counts.sec++
    if (failure === "outage") return new Response("outage", { status: 503 })
    if (url.pathname.includes("company_tickers")) return Response.json({ 0: { ticker: "AAPL", cik_str: 320193 }, 1: { ticker: "CEG", cik_str: 1868275 } })
    if (url.pathname.includes("submissions/CIK0000320193")) {
        return Response.json({ cik: 320193, name: "Apple Inc.", tickers: ["AAPL"], sic: "3571", sicDescription: "Electronic Computers" })
    }
    if (url.pathname.includes("submissions/CIK0001868275")) {
        return Response.json({ cik: 1868275, name: "Constellation Energy Corp", tickers: ["CEG"], sic: "4911", sicDescription: "Electric Services" })
    }
    if (url.pathname.includes("companyfacts")) return Response.json(factDoc)
    throw new Error(`Unhandled SEC fixture path ${url.pathname}`)
}

beforeEach(() => {
    vi.resetModules()
    durable.clear()
    counts = { sec: 0 }
    failure = null
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
    vi.stubEnv("SEC_CONTACT", "offline fixture")
    vi.stubGlobal("fetch", vi.fn(fakeFetch))
})
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

describe("public protocol",()=>{
    it("advertises without any provider sends and rejects >120",async()=>{
        const cap=await import("@/app/api/market-capabilities/route");expect((await cap.GET().then(r=>r.json())).schemaVersion).toBe(1)
        expect(counts.sec).toBe(0)
        const route=await import("@/app/api/history-batch/route");expect((await route.GET(request(`/api/history-batch?symbols=${symbols(121)}`))).status).toBe(400)
    })
    it("classification fetches only SEC issuer metadata, facts remain SEC-only and durable",async()=>{
        const {factsBatch}=await import("../facts")
        const c=await factsBatch(["AAPL","QQQ","UNKNOWN"],"classification")
        expect(Object.keys(c.results)).toHaveLength(3);expect(counts.sec).toBe(2);expect((c.results.AAPL as any).analysisClassification.status).toBe("classified")
        const f:any=await factsBatch(["AAPL"],"facts");expect(f.results.AAPL.raw.epsTTM).toBe(5.555);expect(f.results.AAPL.raw.dividendsPerShareTTM).toBe(1)
        expect(counts.sec).toBe(3)
        const stamp=f.results.AAPL.fetchedAt;vi.setSystemTime(NOW+10000);vi.resetModules()
        const again:any=await(await import("../facts")).factsBatch(["AAPL"],"facts");expect(again.results.AAPL.fetchedAt).toBe(stamp);expect(counts.sec).toBe(3)
    })
    it("keeps the verified Utilities label outside the Discover category catalog", async () => {
        const { factsBatch } = await import("../facts")
        const output = await factsBatch(["CEG"], "classification")
        expect(output.results.CEG).toMatchObject({
            sector: "Utilities", analysisClassification: { status: "classified", sectorId: "utilities" },
        })
    })
    it("keeps SEC issuer facts on the versioned iPhone route", async () => {
        const { GET } = await import("@/app/api/market-data/v1/[route]/route")
        const response = await GET(request("/api/market-data/v1/portfolio-facts?symbols=AAPL"), {
            params: Promise.resolve({ route: "portfolio-facts" }),
        })
        expect(response.status).toBe(200)
        expect(response.headers.get("X-Finna-Market-Source")).toBe("finazon-v1")
        expect((await response.json()).results.AAPL.raw.epsTTM).toBe(5.555)
    })
    it("keeps legacy stock P/E and yield formulas with currency guards",async()=>{
        const { fundamentalsFrom } = await import("@/lib/investing/fundamentals")
        const old = fundamentalsFrom(factDoc, 100)
        const {factsBatch}=await import("../facts");const f:any=await factsBatch(["AAPL"],"facts")
        expect((100/f.results.AAPL.raw.epsTTM).toFixed(2)).toBe(old.peRatio?.toFixed(2))
        expect(f.results.AAPL.raw.dividendsPerShareTTM/100*100).toBe(old.dividendYield)
    })
})

it("handles SEC failure/recovery, no-data and foreigncurrency without fake ratios",async()=>{
    let {factsBatch}=await import("../facts")
    failure="outage";const failed=await factsBatch(["AAPL"],"facts")
    expect(failed.unavailable.AAPL.status).toBe("unavailable");expect(failed.results.AAPL).toBeUndefined()
    failure=null;const backedOff:any=await factsBatch(["AAPL"],"facts")
    expect(backedOff.unavailable.AAPL.status).toBe("unavailable")
    vi.setSystemTime(NOW+120001)
    const recovered:any=await factsBatch(["AAPL","UNKNOWN"],"facts")
    expect(recovered.results.AAPL.raw.epsTTM).toBe(5.555);expect(recovered.results.UNKNOWN.status).toBe("no-data")
    vi.resetModules();durable.clear();vi.unstubAllGlobals()
    const foreign=JSON.parse(JSON.stringify(factDoc).replaceAll('USD','EUR'))
    vi.stubGlobal("fetch",async(input: string | URL | Request)=>String(input).includes("companyfacts")?Response.json(foreign):fakeFetch(input))
    factsBatch=(await import("../facts")).factsBatch
    const result:any=await factsBatch(["AAPL"],"facts")
    expect(result.results.AAPL.issuerCurrency).toBe("EUR");expect(result.results.AAPL.raw.epsTTM).toBeNull();expect(result.results.AAPL.raw.dividendsPerShareTTM).toBeNull()
})
