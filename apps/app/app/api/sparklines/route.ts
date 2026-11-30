import { NextRequest, NextResponse } from "next/server"
import { admittedEquities, productionMarket } from "@/lib/market-provider/production"
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const raw = request.nextUrl.searchParams.get("symbols")
    const selection = marketSymbolsParameter(raw ?? "", 25)
    if (!selection) return NextResponse.json({ error: "Invalid symbols." }, { status: 400 })
    if (!selection.symbols.length) return NextResponse.json({ sparklines: {} })
    try {
        const { admitted } = await admittedEquities(selection.symbols)
        const start = new Date(Date.now() - 40 * 86400_000)
        const market = productionMarket()
        const cached = await market.cachedDaily(admitted, start, 40)
        // Decoration shares daily history already requested by chart and
        // returns screens. It never spends another vendor request.
        const sparklines: Record<string, number[]> = Object.create(null)
        for (const [index, bars] of cached.entries()) {
            if (bars && bars.length > 1) sparklines[admitted[index]] = bars.map(bar => bar.c)
        }
        return NextResponse.json({ sparklines }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Sparklines are unavailable.") }
}
