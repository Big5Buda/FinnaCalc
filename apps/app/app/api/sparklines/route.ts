import { NextRequest, NextResponse } from "next/server"
import { admittedEquities, productionMarket } from "@/lib/market-provider/production"
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"
import { displayHistoryRetention } from "@/lib/market-provider/finazon"

export const dynamic = "force-dynamic"
const overviewFunds = new Set(["SPY", "QQQ", "IWM", "DIA"])

export async function GET(request: NextRequest) {
    const raw = request.nextUrl.searchParams.get("symbols")
    const selection = marketSymbolsParameter(raw ?? "", 25)
    if (!selection) return NextResponse.json({ error: "Invalid symbols." }, { status: 400 })
    if (!selection.symbols.length) return NextResponse.json({ sparklines: {} })
    try {
        const { admitted } = await admittedEquities(selection.symbols)
        const now = Date.now()
        const start = new Date(now - 40 * 86400_000)
        const market = productionMarket()
        const cached = await market.cachedHistory(admitted, "1Day", start, 40, "split")
        // Older builds still read already-warm Watchlist history here.
        const refreshOverview = selection.symbols.every(symbol => overviewFunds.has(symbol))
        const cold = admitted.map((_, i) => i).filter(i => (cached[i]?.series.length ?? 0) < 2)
        const expired = admitted.map((_, i) => i).filter(i =>
            (cached[i]?.series.length ?? 0) >= 2 && cached[i]!.expiresAt <= now / 1000)
        const candidates = refreshOverview ? [...cold, ...expired] : []
        await Promise.all(candidates.map(async i => {
            try {
                const updated = await market.history(admitted[i], "1Day", start, 40, "split")
                if (updated.series.length >= 2) cached[i] = updated
            } catch (error) {
                if (!(error instanceof MarketUnavailable)) throw error
            }
        }))
        const sparklines: Record<string, number[]> = Object.create(null)
        for (const [index, entry] of cached.entries()) {
            if (entry && entry.series.length > 1 && entry.fetchedAt + displayHistoryRetention > now / 1000) {
                sparklines[admitted[index]] = entry.series.map(bar => bar.c)
            }
        }
        return NextResponse.json({ sparklines }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Sparklines are unavailable.") }
}
