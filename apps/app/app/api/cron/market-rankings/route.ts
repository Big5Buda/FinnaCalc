import { timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { MarketUnavailable, marketDatabase } from "@/lib/market-provider/acquisition"
import { overnightTick, tickBearer } from "@/lib/market-provider/overnight-rankings"
import { productionMarket } from "@/lib/market-provider/production"

// The overnight daily-rankings minute tick, called by Supabase pg_cron + pg_net
// with a bearer derived from CRON_SECRET for this route only (never the raw
// secret). Gates, window and calendar are checked inside; outside them it
// returns immediately. See docs/market-rankings-overnight.md.
export const dynamic = "force-dynamic"
export const maxDuration = 60

function authorized(request: NextRequest): boolean {
    const secret = process.env.CRON_SECRET
    if (!secret) return false
    const expected = Buffer.from("Bearer " + tickBearer(secret))
    const supplied = Buffer.from(request.headers.get("authorization") ?? "")
    return supplied.length === expected.length && timingSafeEqual(expected, supplied)
}

export async function POST(request: NextRequest) {
    if (!authorized(request)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 })
    const rpc = marketDatabase()
    const market = productionMarket()
    if (!rpc || !market.configured) return NextResponse.json({ error: "Not configured." }, { status: 503, headers: { "Cache-Control": "no-store" } })
    try {
        return NextResponse.json(await overnightTick({ rpc, market }), { headers: { "Cache-Control": "no-store" } })
    } catch (error) {
        if (!(error instanceof MarketUnavailable)) console.error("[market-rankings-tick]", error instanceof Error ? error.message : "unknown failure")
        return NextResponse.json({ error: "Tick failed." }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
}
