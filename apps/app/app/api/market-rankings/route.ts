import { NextRequest, NextResponse } from "next/server"
import { MarketUnavailable } from "@/lib/market-provider/acquisition"
import { sharedMarketRankings } from "@/lib/market-provider/finazon-rankings"
import { productionMarket } from "@/lib/market-provider/production"

// Most active / movers / gainers / losers among a fixed set of six liquid U.S.
// stocks, from the existing Finazon feed, each row priced at the shared cutoff.
// Clients opt in with ?scope=finazon-basic:
// older builds label this route's volume as extended-hours trading-day volume,
// so without the opt-in it keeps answering 503 and acquires nothing.
// See docs/deploying.md.
export const dynamic = "force-dynamic"

const UNAVAILABLE = "Rankings are unavailable."
const SCOPE = "finazon-basic"

function unavailable() {
    return NextResponse.json({ error: UNAVAILABLE }, { status: 503, headers: { "Cache-Control": "no-store" } })
}

export async function GET(request: NextRequest) {
    if (request.nextUrl.searchParams.get("scope") !== SCOPE) return unavailable()
    try {
        const body = await sharedMarketRankings(productionMarket())
        return NextResponse.json(body, {
            headers: {
                "Cache-Control": "no-store",
                "X-Finna-Market-Source": "finazon-v1",
                // Sum of the provider's regular-session 5-minute bars from the open
                // through asOf: the feed's venues, not consolidated market volume.
                "X-Finna-Volume-Scope": "regular-session-feed",
            },
        })
    } catch (error) {
        if (error instanceof MarketUnavailable && error.reason === "capacity") {
            const fromRetry = error.retryAt ? Math.ceil(error.retryAt - Date.now() / 1000) : 0
            const wait = Math.max(1, Math.min(900, error.cooldown || fromRetry || 60))
            return NextResponse.json({ error: "Rankings are updating.", code: "rankings_warming", retryAfterSeconds: wait }, {
                status: 429,
                headers: { "Cache-Control": "no-store", "Retry-After": String(wait) },
            })
        }
        if (!(error instanceof MarketUnavailable)) console.error("[market-rankings]", error instanceof Error ? error.message : "unknown failure")
        return unavailable()
    }
}
