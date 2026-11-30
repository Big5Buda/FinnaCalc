import { NextResponse } from "next/server"
import { marketDatabase } from "@/lib/market-provider/acquisition"
import { productionMarket } from "@/lib/market-provider/production"
import { finazonResponseHeaders } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export async function GET() {
    return NextResponse.json({ schemaVersion: 1, maxSymbols: 120, quotes: true, history: true,
        facts: true, viewerTTL: 60, factsTTL: 86400, provider: "finazon", marketSourceVersion: 1,
        available: productionMarket().configured && marketDatabase() !== null },
    { headers: finazonResponseHeaders() })
}
