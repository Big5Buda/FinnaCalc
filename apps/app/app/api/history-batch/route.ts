import { NextRequest, NextResponse } from "next/server"
import { candleRequest, candleResponse, closedSessionDisplayUntil } from "@/lib/market-provider/candle-response"
import { admittedEquities, productionMarket } from "@/lib/market-provider/production"
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response"
import { displayHistoryRetention } from "@/lib/market-provider/finazon"
import { historyQuota, marketQuota, MarketUnavailable } from "@/lib/market-provider/acquisition"

export const dynamic = "force-dynamic"
export const maxDuration = 30

export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams
    const wanted = marketSymbolsParameter(params.get("symbols"), 120)
    if (!wanted?.symbols.length || wanted.truncated.length) {
        return NextResponse.json({ error: "Invalid symbols." }, { status: 400 })
    }
    try {
        const { admitted } = await admittedEquities(wanted.symbols)
        const { timeframe, start, rows, adjustment, served, sharedWeek } = candleRequest(params)
        const market = productionMarket()
        const history = await market.cachedHistory(admitted, timeframe, start, rows, adjustment, sharedWeek)
        const now = Date.now() / 1000
        const display = params.get("displayHistory") === "1"
        function finished(row: (typeof history)[number]) {
            return display && served === "1D" && row
                ? closedSessionDisplayUntil(row.series, timeframe, row.fetchedAt, now * 1000, displayHistoryRetention) : null
        }
        const cold = admitted.filter((_, index) => (history[index]?.series.length ?? 0) < 2).sort()
        const expired = admitted.filter((_, index) => (history[index]?.series.length ?? 0) >= 2 && history[index]!.expiresAt <= now && (finished(history[index]) ?? 0) <= now).sort()
        const demand = admitted.length === 1 || served === "1D" || served === "1W" ? "interactive" : "analysis"
        const { rpm, total } = marketQuota("time_series")
        const perBatch = Math.min(historyQuota(demand, rpm), total, 12)
        const retryBySymbol = new Map<string, number>()
        if (perBatch > 0) {
            const foreground = [cold, expired].flatMap(group => {
                const startIndex = Math.floor(now / 60) * perBatch % group.length
                return [...group.slice(startIndex), ...group.slice(0, startIndex)]
            }).slice(0, perBatch)
            await Promise.all(foreground.map(async symbol => {
                try {
                    const index = admitted.indexOf(symbol)
                    const updated = await market.history(symbol, timeframe, start, rows, adjustment, demand, sharedWeek)
                    if (updated.series.length >= 2 || !history[index]) history[index] = updated
                    if (updated.retryAt) retryBySymbol.set(symbol, updated.retryAt)
                } catch (error) {
                    if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
                    if (error.retryAt || error.cooldown > 0) retryBySymbol.set(symbol, error.retryAt ?? Date.now() / 1000 + error.cooldown)
                }
            }))
        }
        const results: Record<string, unknown> = Object.create(null)
        const unavailable: Record<string, { status: string; reason: string; retryAt?: number }> = Object.create(null)
        for (const symbol of wanted.symbols) {
            const index = admitted.indexOf(symbol)
            const row = index < 0 ? null : history[index]
            const expiresAt = Math.max(row?.expiresAt ?? 0, finished(row) ?? 0)
            const fresh = !!row && expiresAt > Date.now() / 1000
            const staleUntil = row ? row.fetchedAt + displayHistoryRetention : 0
            if (!row || (!fresh && (!display || staleUntil <= Date.now() / 1000))) {
                unavailable[symbol] = index < 0 ? { status: "unsupported", reason: "outside-equity-reference" }
                    : { status: "unavailable", reason: "history-not-current", retryAt: retryBySymbol.get(symbol) }
                continue
            }
            const body = candleResponse(symbol, served, row.series, timeframe, Date.now(), row.earliestPrecision)
            if (body.points.length < 2) {
                unavailable[symbol] = { status: "unavailable", reason: "history-insufficient", retryAt: retryBySymbol.get(symbol) }
                continue
            }
            results[symbol] = { ...body, complete: true, source: "Finazon",
                resolution: row.resolution, earliestPrecision: row.earliestPrecision, rowLimited: row.rowLimited,
                ...(fresh ? {} : { staleUntil, retryAt: retryBySymbol.get(symbol) }),
                fetchedAt: row.fetchedAt, expiresAt, asOf: body.points.at(-1)?.t ?? null }
        }
        return NextResponse.json({ schemaVersion: 1, requested: wanted.symbols, results, unavailable },
            { headers: { "Cache-Control": "no-store" } })
    } catch (error) { return marketError(error, "Price history is unavailable.") }
}
