import { NextRequest, NextResponse } from "next/server"
import { candleRequest, candleResponse } from "@/lib/market-provider/candle-response"
import { admittedEquities, productionMarket } from "@/lib/market-provider/production"
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"

export const dynamic = "force-dynamic"
export const maxDuration = 30

export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams
    const wanted = marketSymbolsParameter(params.get("symbols"), 120)
    if (!wanted?.symbols.length || wanted.truncated.length) {
        return NextResponse.json({ error: "Invalid symbols." }, { status: 400 })
    }
    try {
        const { admitted } = await admittedEquities(wanted.symbols)
        const { timeframe, start, rows, adjustment, served } = candleRequest(params)
        const market = productionMarket()
        const history = await market.cachedHistory(admitted, timeframe, start, rows, adjustment)
        const missing = admitted.filter((_, index) => !history[index]).sort()
        if (missing.length) {
            const startIndex = Math.floor(Date.now() / 60_000) % missing.length
            const foreground = [...missing.slice(startIndex), ...missing.slice(0, startIndex)].slice(0, 3)
            await Promise.all(foreground.map(async symbol => {
                try {
                    history[admitted.indexOf(symbol)] = await market.history(symbol, timeframe, start, rows, adjustment)
                } catch (error) {
                    if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
                }
            }))
        }
        const results: Record<string, unknown> = Object.create(null)
        const unavailable: Record<string, { status: string; reason: string }> = Object.create(null)
        for (const symbol of wanted.symbols) {
            const index = admitted.indexOf(symbol)
            const row = index < 0 ? null : history[index]
            if (!row || row.expiresAt <= Date.now() / 1000) {
                unavailable[symbol] = index < 0 ? { status: "unsupported", reason: "outside-equity-reference" }
                    : { status: "unavailable", reason: "history-not-current" }
                continue
            }
            const body = candleResponse(symbol, served, start, row.series, false, timeframe)
            results[symbol] = { ...body, complete: true, source: "Finazon",
                fetchedAt: row.fetchedAt, expiresAt: row.expiresAt, asOf: body.points.at(-1)?.t ?? null }
        }
        return NextResponse.json({ schemaVersion: 1, requested: wanted.symbols, results, unavailable },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Price history is unavailable.") }
}
