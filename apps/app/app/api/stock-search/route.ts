import { NextRequest, NextResponse } from "next/server"
import { searchSymbols } from "@/lib/investing/names"
import { marketReference } from "@/lib/market-provider/production"
import { marketError } from "@/lib/market-provider/route-response"
import { isListedFilingSecurity } from "@/lib/investing/filing-tickers"
import { equitySymbol } from "@/lib/market-provider/contracts"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const listed = request.nextUrl.searchParams.get("listedSymbols")
    const keywords = request.nextUrl.searchParams.get("keywords")?.trim()
    try {
        if (listed !== null) {
            const symbols = [...new Set(listed.split(",").map(equitySymbol))]
            if (!symbols.length || symbols.length > 100 || symbols.some(symbol => symbol === null)) {
                return NextResponse.json({ error: "Pass up to 100 valid tickers." }, { status: 400 })
            }
            const requested = symbols.filter((symbol): symbol is string => symbol !== null)
            const rows = await marketReference(requested)
            return NextResponse.json(rows.filter(row =>
                requested.includes(row.symbol) && isListedFilingSecurity(row)
            ).map(row => ({ "1. symbol": row.symbol, "2. name": row.name, "4. region": "United States", verifiedListing: true })))
        }
        if (!keywords || keywords.length > 48) return NextResponse.json({ error: "Keywords are required." }, { status: 400 })
        const listingMatches = await marketReference([], keywords)
        // Search returns ticker identities. Quote availability is checked when an instrument is opened.
        const matches = await searchSymbols(keywords, 10, listingMatches)
        return NextResponse.json(matches.filter(row => equitySymbol(row.symbol)).map(row => ({
            "1. symbol": row.symbol, "2. name": row.name, "4. region": "United States",
        })))
    } catch (error) { return marketError(error, "Stock search is unavailable.") }
}
