import { NextResponse } from "next/server"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"
import { marketRankingsCached } from "@/lib/market-provider/massive-rankings"
import { marketError } from "@/lib/market-provider/route-response"

// Full-market most active / gainers / losers from the licensed Massive feed.
// Off unless MASSIVE_MARKET_RANKINGS_ENABLED=true; see docs/deploying.md.
export const dynamic = "force-dynamic"

const UNAVAILABLE = "Full-market rankings are unavailable."

export async function GET() {
    try {
        const body = await marketRankingsCached()
        return NextResponse.json(body, {
            headers: {
                "Cache-Control": "no-store",
                "X-Finna-Market-Source": "massive-v1",
                // volume is the provider's trading-day volume: pre-market, after-hours
                // and overnight shares included. Prices are regular-session only.
                "X-Finna-Volume-Scope": "provider-day-including-extended-hours",
            },
        })
    } catch (error) {
        if (error instanceof MarketUnavailable && error.reason === "capacity") return marketError(error, UNAVAILABLE)
        if (!(error instanceof MarketUnavailable)) console.error("[market-rankings]", error instanceof Error ? error.message : "unknown failure")
        return NextResponse.json({ error: UNAVAILABLE }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
}
