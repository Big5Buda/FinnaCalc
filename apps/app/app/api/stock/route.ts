import { NextRequest, NextResponse } from "next/server"
import { fetchQuote } from "@/lib/quotes"
import { stockResponse } from "@/lib/market-provider/stock-response"
import { admittedEquities, productionMarket, quoteReadings, readingIsCurrent } from "@/lib/market-provider/production"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"
import { marketError } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const symbol = request.nextUrl.searchParams.get("symbol")?.toUpperCase().trim()
    if (!symbol || symbol.length > 16) return NextResponse.json({ error: "Symbol is required." }, { status: 400 })
    try {
        if (request.nextUrl.searchParams.get("profile") === "1") {
            const { admitted, listings, knownNames } = await admittedEquities([symbol])
            if (!admitted.length) throw new MarketUnavailable("unsupported")
            const now = Date.now()
            const readings = await quoteReadings(productionMarket(), [symbol], "none", now).catch(error => {
                if (!(error instanceof MarketUnavailable)) throw error
                return null
            })
            const reading = readings?.get(symbol)
            const observation = reading && readingIsCurrent(reading, now) ? reading.observation : null
            const previousClose = observation?.previousClose ?? null
            const change = observation && previousClose !== null ? observation.price - previousClose : null
            const body = await stockResponse(symbol, {
                price: observation?.price ?? null, change,
                changePct: change === null || previousClose === null ? null : change / previousClose * 100,
                asOf: observation?.observedAt ?? null, isStale: false, name: knownNames[symbol] ?? null,
            }, listings.get(symbol) ?? null, { high: observation?.high52 ?? null, low: observation?.low52 ?? null }, true, "N/A")
            return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } })
        }
        const { quote, listing } = await fetchQuote(symbol)
        const { high52, low52 } = quote.reading.observation
        const body = await stockResponse(symbol, quote, listing, { high: high52, low: low52 }, true, "N/A")
        return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Stock data is unavailable.") }
}
