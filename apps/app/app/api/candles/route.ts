import { NextRequest, NextResponse } from "next/server"
import { candleRequest, candleResponse } from "@/lib/market-provider/candle-response"
import { admittedEquities, productionMarket } from "@/lib/market-provider/production"
import { marketError } from "@/lib/market-provider/route-response"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams
    const symbol = params.get("symbol")?.toUpperCase().trim()
    if (!symbol || symbol.length > 16) return NextResponse.json({ error: "symbol is required" }, { status: 400 })
    try {
        if (!(await admittedEquities([symbol])).admitted.length) throw new MarketUnavailable("unsupported")
        const { timeframe, start, rows, adjustment, served, sharedWeek } = candleRequest(params)
        const { series, resolution, earliestPrecision, rowLimited } = await productionMarket().history(symbol, timeframe, start, rows, adjustment, "interactive", sharedWeek)
        const body = candleResponse(symbol, served, series, timeframe, Date.now(), earliestPrecision)
        return NextResponse.json({ ...body, resolution, earliestPrecision, rowLimited },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Price history is unavailable.") }
}
