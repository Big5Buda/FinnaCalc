import { NextRequest, NextResponse } from "next/server"
import { searchSymbols } from "@/lib/investing/names"
import { marketReference } from "@/lib/market-provider/production"
import { marketError } from "@/lib/market-provider/route-response"
import { equitySymbol } from "@/lib/market-provider/contracts"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const keywords = request.nextUrl.searchParams.get("keywords")?.trim()
    if (!keywords || keywords.length > 48) return NextResponse.json({ error: "Keywords are required." }, { status: 400 })
    try {
        const listingMatches = await marketReference([], keywords)
        // Search returns ticker identities. Quote availability is checked when an instrument is opened.
        const matches = await searchSymbols(keywords, 10, listingMatches)
        return NextResponse.json(matches.filter(row => equitySymbol(row.symbol)).map(row => ({
            "1. symbol": row.symbol, "2. name": row.name, "4. region": "United States",
        })))
    } catch (error) { return marketError(error, "Stock search is unavailable.") }
}
