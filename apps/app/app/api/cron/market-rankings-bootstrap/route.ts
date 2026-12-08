import { timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { MarketUnavailable, marketDatabase } from "@/lib/market-provider/acquisition"
import { tickBearer } from "@/lib/market-provider/overnight-rankings"

// Daily Vercel cron (vercel.json, 02:00 UTC, before the overnight window in
// both DST states). Authenticated with CRON_SECRET; hands Supabase only the
// derived tick bearer. The database registers the minute tick when its scan
// gate is on and removes it when off, and prunes old scan rows. No provider calls.
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const secret = process.env.CRON_SECRET
    const expected = Buffer.from("Bearer " + (secret ?? ""))
    const supplied = Buffer.from(request.headers.get("authorization") ?? "")
    if (!secret || supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
        return NextResponse.json({ error: "Unauthorized." }, { status: 401 })
    }
    const rpc = marketDatabase()
    if (!rpc) return NextResponse.json({ error: "Not configured." }, { status: 503, headers: { "Cache-Control": "no-store" } })
    try {
        const status = await rpc("market_ranking_scheduler", { p_bearer: tickBearer(secret) })
        return NextResponse.json({ status }, { headers: { "Cache-Control": "no-store" } })
    } catch (error) {
        if (!(error instanceof MarketUnavailable)) console.error("[market-rankings-bootstrap]", error instanceof Error ? error.message : "unknown failure")
        return NextResponse.json({ error: "Bootstrap failed." }, { status: 503, headers: { "Cache-Control": "no-store" } })
    }
}
