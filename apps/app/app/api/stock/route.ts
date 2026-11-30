import { NextRequest, NextResponse } from "next/server"
import { fetchQuote } from "@/lib/quotes"
import { stockResponse } from "@/lib/market-provider/stock-response"
import { marketError } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const symbol = request.nextUrl.searchParams.get("symbol")?.toUpperCase().trim()
    if (!symbol || symbol.length > 16) return NextResponse.json({ error: "Symbol is required." }, { status: 400 })
    try {
        const { quote, listing } = await fetchQuote(symbol)
        const { high52, low52 } = quote.reading.observation
        const body = await stockResponse(symbol, quote, listing, { high: high52, low: low52 }, true, "N/A")
        return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Stock data is unavailable.") }
}
