import { candleRequest, candleResponse } from "./candle-response"
import { equitySymbol, type EquityMarketData, type MarketListing, type MarketObservation } from "./contracts"

export const quoteAgeLimit = 7 * 86400_000

export function currentMarketObservation(value: MarketObservation, now: number): boolean {
    const t = Date.parse(value.observedAt)
    return Number.isFinite(t) && t <= now + 300_000 && now - t <= quoteAgeLimit
}

export function quoteStats(symbol: string, quote: MarketObservation, now: number, name: string | null = null) {
    if (quote.previousClose === null || !currentMarketObservation(quote, now)) return null
    const change = quote.price - quote.previousClose
    return { symbol, name, price: quote.price, change, changePct: change / quote.previousClose * 100 }
}

export function marketSymbols(params: URLSearchParams) {
    const asked = [...new Set((params.get("symbols") ?? "").split(",").map(equitySymbol).filter((s): s is string => !!s))]
    return { symbols: asked.slice(0, 120), truncated: asked.slice(120) }
}

export async function previewCandles(provider: EquityMarketData, params: URLSearchParams, now = Date.now()) {
    const symbol = equitySymbol(params.get("symbol") ?? "")
    if (!symbol) return null
    const { timeframe, start, rows, adjustment, served } = candleRequest(params, now)
    const series = await provider.candles(symbol, timeframe, start, rows, adjustment)
    return candleResponse(symbol, served, start, series, false, timeframe)
}

export async function previewQuotes(provider: EquityMarketData & {
    observationBatch?: (symbols: string[]) => Promise<Record<string, MarketObservation>>
    listing?: (symbol: string) => Promise<MarketListing | null>
}, params: URLSearchParams, now = Date.now()) {
    const { symbols, truncated } = marketSymbols(params)
    if (!symbols.length) return null
    const batch = provider.observationBatch ? await provider.observationBatch(symbols) : null
    const stats = []
    for (const symbol of symbols) {
        const quote = batch ? batch[symbol] : await provider.observation(symbol)
        if (!quote) continue
        const name = params.get("names") !== "0" && provider.listing ? (await provider.listing(symbol))?.name ?? null : null
        const row = quoteStats(symbol, quote, now, name)
        if (row) stats.push(row)
    }
    return truncated.length ? { stats, truncated } : { stats }
}
