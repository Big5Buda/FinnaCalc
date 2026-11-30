import { NextRequest, NextResponse } from "next/server"
import { fetchDisplayQuotes, fetchQuotes } from "@/lib/quotes"
import { SECTOR_UNIVERSE as SECTORS } from "@/lib/investing/catalog"
import { marketError } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export interface StockQuote {
    symbol: string
    name: string
    sector: string
    sectorColor: string
    price: number
    change: number
    changesPercentage: number
    volume: number
    high: number
    low: number
    open: number
    previousClose: number
    logo: string
}

export interface SectorSummary {
    id: string
    name: string
    color: string
    avgChange: number
    stockCount: number
}

const session = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" })

export async function GET(request: NextRequest) {
    const sectorID = request.nextUrl.searchParams.get("sector")
    const sectors = sectorID ? SECTORS.filter(sector => sector.id === sectorID) : SECTORS
    if (!sectors.length) return NextResponse.json({ error: "Unknown sector." }, { status: 400 })
    const instruments = sectors.flatMap(sector => sector.stocks.map(stock => ({ ...stock, sector })))
    const constituents = sectorID ? instruments.map(({ symbol, name, sector }) =>
        ({ symbol, name, sector: sector.name, logo: "", price: null })) : undefined
    if (constituents && request.nextUrl.searchParams.get("metadataOnly") === "1") {
        return NextResponse.json({ stocks: [], gainers: [], losers: [], mostActive: [], sectorSummary: [], timestamp: 0, constituents })
    }
    try {
        const symbols = [...new Set(instruments.map(stock => stock.symbol))]
        // Keep Discover cache-only. A sector uses the inexpensive display price
        // budget for cold members and reserves observed quotes for rankings.
        const display = sectorID ? await fetchDisplayQuotes(symbols) : null
        const { quotes } = display ?? await fetchQuotes(symbols, "none")
        const priced = constituents?.map(member => {
            const quote = quotes.get(member.symbol)
            const displayPrice = display?.prices.get(member.symbol)
            const price = quote && !quote.isStale && Number.isFinite(quote.price) && quote.price > 0 ? quote.price
                : displayPrice && displayPrice.expiresAt > Date.now() / 1000 ? displayPrice.price : null
            return { ...member, price }
        })
        const observed: number[] = []
        const bases = new Set<string>()
        const stocks: StockQuote[] = instruments.flatMap(({ symbol, name, sector }) => {
            const quote = quotes.get(symbol)
            if (!quote || quote.isStale || quote.change === null || quote.changePct === null) return []
            const { volume, high, low, open, previousClose } = quote.reading.observation
            if (volume === null || high === null || low === null || open === null || previousClose === null) return []
            observed.push(Date.parse(quote.asOf))
            bases.add(quote.reading.basis)
            return [{ symbol, name, sector: sector.name, sectorColor: sector.color, price: quote.price,
                change: quote.change, changesPercentage: quote.changePct, volume, high, low, open, previousClose, logo: "" }]
        })
        const earliest = observed.length ? Math.min(...observed) : 0
        const latest = observed.length ? Math.max(...observed) : 0
        // Keep partial constituents usable. Never rank the incomplete universe
        // or combine observations from different exchange sessions.
        const rankable = sectorID === null && stocks.length === instruments.length
            && bases.size === 1 && session.format(earliest) === session.format(latest) && latest - earliest <= 5 * 60_000
        const gainers = rankable ? stocks.filter(row => row.changesPercentage > 0)
            .sort((a, b) => b.changesPercentage - a.changesPercentage).slice(0, 10) : []
        const losers = rankable ? stocks.filter(row => row.changesPercentage < 0)
            .sort((a, b) => a.changesPercentage - b.changesPercentage).slice(0, 10) : []
        const mostActive = rankable ? [...stocks].sort((a, b) => b.volume - a.volume).slice(0, 10) : []
        const sectorSummary: SectorSummary[] = sectors.flatMap(sector => {
            const rows = stocks.filter(stock => stock.sector === sector.name)
            if (rows.length !== sector.stocks.length) return []
            const avgChange = rows.reduce((sum, row) => sum + row.changesPercentage, 0) / rows.length
            return [{ id: sector.id, name: sector.name, color: sector.color, avgChange: Number(avgChange.toFixed(2)), stockCount: rows.length }]
        })
        return NextResponse.json({ stocks, gainers, losers, mostActive, sectorSummary, timestamp: earliest, ...(priced ? { constituents: priced } : {}) },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Market overview data is unavailable.") }
}
