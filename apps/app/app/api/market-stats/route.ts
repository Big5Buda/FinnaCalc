import { NextRequest, NextResponse } from "next/server"
import { fetchDisplayQuotes, fetchQuotes } from "@/lib/quotes"
import { displayPriceRetention } from "@/lib/market-provider/finazon"
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"
export const maxDuration = 30

export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams
    const wanted = marketSymbolsParameter(params.get("symbols"), 120)
    if (!wanted?.symbols.length) return NextResponse.json({ error: "symbols is required." }, { status: 400 })
    try {
        const modern = params.get("schemaVersion") === "1"
        const display = modern && params.get("displayPrices") === "1"
            ? await fetchDisplayQuotes(wanted.symbols) : null
        const { quotes, admitted } = display ?? await fetchQuotes(wanted.symbols)
        const stats = []
        const metadataBySymbol: Record<string, unknown> = Object.create(null)
        const unavailable: Record<string, { status: string; reason: string }> = Object.create(null)
        for (const symbol of wanted.symbols) {
            const quote = quotes.get(symbol)
            if (!quote || quote.isStale) {
                const price = display?.prices.get(symbol)
                if (price && display) {
                    const name = display.listings.get(symbol)?.name ?? display.knownNames[symbol] ?? null
                    stats.push({ symbol, price: price.price, change: null, changePct: null, name: params.get("names") === "0" ? null : name })
                    const stale = price.expiresAt <= Date.now() / 1000
                    metadataBySymbol[symbol] = { source: "Finazon price", asOf: null,
                        fetchedAt: price.fetchedAt, expiresAt: price.expiresAt, status: stale ? "stale" : "ok", currency: "USD",
                        ...(stale ? { staleUntil: price.fetchedAt + displayPriceRetention } : {}),
                        price: price.price, change: null, changePct: null }
                    continue
                }
                unavailable[symbol] = admitted.has(symbol)
                    ? { status: "unavailable", reason: "not-current" }
                    : { status: "unsupported", reason: "outside-equity-reference" }
                continue
            }
            const { reading, price, change, changePct } = quote
            if (modern || changePct !== null) stats.push({ symbol, price, change, changePct, name: params.get("names") === "0" ? null : quote.name })
            metadataBySymbol[symbol] = { source: "Finazon " + reading.basis, asOf: Date.parse(quote.asOf) / 1000,
                fetchedAt: reading.fetchedAt, expiresAt: reading.expiresAt, status: "ok", currency: "USD", price, change, changePct }
        }
        if (!modern && !stats.length && Object.values(unavailable).some(row => row.status === "unavailable")) {
            return NextResponse.json({ error: "Market data is temporarily unavailable." },
                { status: 503, headers: { "Cache-Control": "no-store" } })
        }
        return NextResponse.json({ stats, ...(wanted.truncated.length ? { truncated: wanted.truncated } : {}),
            ...(modern ? { schemaVersion: 1, metadataBySymbol, unavailable, retryAt: display?.retryAt } : {}) },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error) }
}
