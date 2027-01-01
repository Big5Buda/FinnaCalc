import { NextRequest, NextResponse } from "next/server"
import { MarketUnavailable, marketDatabase } from "@/lib/market-provider/acquisition"
import { sharedMarketRankings } from "@/lib/market-provider/finazon-rankings"
import { servedDailyRankings } from "@/lib/market-provider/overnight-rankings"
import { publicMarketMoverLists } from "@/lib/market-provider/public-market-movers"
import { publicCompletedScreenMovers } from "@/lib/market-provider/private-screener-reader"
import { productionMarket } from "@/lib/market-provider/production"

// Most active / movers / gainers / losers among a fixed set of six liquid U.S.
// stocks, from the existing Finazon feed, each row priced at the shared cutoff.
// Clients opt in with ?scope=finazon-basic:
// older builds label this route's volume as extended-hours trading-day volume,
// so without the opt-in it keeps answering 503 and acquires nothing.
// ?scope=finazon-daily serves the approved overnight daily snapshot, read-only,
// once the database gates allow it; until then it answers exactly as
// finazon-basic. See docs/deploying.md and docs/market-rankings-overnight.md.
export const dynamic = "force-dynamic"

const UNAVAILABLE = "Rankings are unavailable."
const SCOPES = new Set(["finazon-basic", "finazon-daily"])

function unavailable() {
    return NextResponse.json({ error: UNAVAILABLE }, { status: 503, headers: { "Cache-Control": "no-store" } })
}

export async function GET(request: NextRequest) {
    const scope = request.nextUrl.searchParams.get("scope")
    if (!scope || !SCOPES.has(scope)) return unavailable()
    if (scope === "finazon-daily") {
        const published = await publicCompletedScreenMovers().catch(() => null) ?? await publicMarketMoverLists()
        if (published) return NextResponse.json(published, {
            headers: { "Cache-Control": "public, max-age=30" },
        })
        try {
            const daily = await servedDailyRankings(marketDatabase())
            if (daily) return NextResponse.json(daily, {
                headers: {
                    "Cache-Control": "no-store",
                    "X-Finna-Market-Source": "finazon-v1",
                    // One split-adjusted daily bar per symbol for the session in sessionDate.
                    "X-Finna-Volume-Scope": "consolidated-daily",
                },
            })
        } catch (error) {
            if (!(error instanceof MarketUnavailable)) console.error("[market-rankings] daily", error instanceof Error ? error.message : "unknown failure")
        }
    }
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
