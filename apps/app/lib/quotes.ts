import { createHash } from "node:crypto"
import { marketQuota, MarketUnavailable } from "./market-provider/acquisition"
import { admittedEquities, displayChartReading, isCryptoSymbol, productionMarket, quoteReadings, readingIsCurrent } from "./market-provider/production"
import type { QuoteReading } from "./market-provider/finazon"
import type { MarketListing } from "./market-provider/contracts"

export type LiveQuote = {
    price: number
    asOf: string
    isStale: boolean
    change: number | null
    changePct: number | null
    name: string | null
    reading: QuoteReading
}

function liveQuote(reading: QuoteReading, name: string | null, now: number, display = false): LiveQuote {
    const { price, observedAt, previousClose } = reading.observation
    const isStale = !(display ? displayChartReading(reading, now) : readingIsCurrent(reading, now))
    const change = previousClose === null || isStale ? null : price - previousClose
    return { price, asOf: observedAt, isStale, change, changePct: change === null || previousClose === null
        ? null : change / previousClose * 100, name, reading }
}

export async function fetchQuotes(symbols: string[], mode: "single" | "batch" | "none" = "batch") {
    const { admitted, listings, knownNames } = await admittedEquities(symbols)
    const now = Date.now()
    const readings = await quoteReadings(productionMarket(), admitted, mode, now)
    const quotes = new Map<string, LiveQuote>()
    for (const [symbol, reading] of readings) {
        quotes.set(symbol, liveQuote(reading, listings.get(symbol)?.name ?? knownNames[symbol] ?? null, now))
    }
    return { quotes, admitted: new Set(admitted), listings, knownNames }
}

export async function fetchQuote(symbol: string): Promise<{ quote: LiveQuote; listing: MarketListing | null }> {
    const { quotes, admitted, listings } = await fetchQuotes([symbol], "single")
    const quote = quotes.get(symbol)
    if (!quote) {
        if (!admitted.has(symbol) && !isCryptoSymbol(symbol)) throw new MarketUnavailable("unsupported")
        throw new MarketUnavailable(isCryptoSymbol(symbol) && !admitted.has(symbol) ? "unsupported" : "capacity")
    }
    let listing = listings.get(symbol) ?? null
    if (!listing) {
        try { listing = await productionMarket().listing(symbol) } catch (error) {
            if (!(error instanceof MarketUnavailable)) throw error
        }
    }
    return { quote, listing }
}

/** Display-only fallback. Verified chart closes stay on this route. */
export async function fetchDisplayQuotes(symbols: string[]) {
    const { quotes, admitted, listings, knownNames } = await fetchQuotes(symbols, "none")
    const market = productionMarket()
    const needsQuote = [...admitted].filter(symbol => {
        const quote = quotes.get(symbol)
        return quote?.isStale !== false || quote.changePct === null
    })
    const chartQuotes = await market.cachedChartQuotes(needsQuote)
    const checkedAt = Date.now()
    chartQuotes.forEach((source, index) => {
        const reading = source && displayChartReading(source, checkedAt)
        if (!reading) return
        const symbol = needsQuote[index]
        const existing = quotes.get(symbol)
        if (existing?.isStale === false && (reading.observation.previousClose === null
            || Date.parse(reading.observation.observedAt) < Date.parse(existing.asOf))) return
        quotes.set(symbol, liveQuote(reading, listings.get(symbol)?.name ?? knownNames[symbol] ?? null, checkedAt, true))
    })
    const missing = [...admitted].filter(symbol => quotes.get(symbol)?.isStale !== false)
    const cached = await market.cachedDisplayPrices(missing)
    const prices = new Map(missing.flatMap((symbol, index) => {
        const reading = cached[index]
        return reading ? [[symbol, reading] as const] : []
    }))
    const now = Date.now() / 1000
    const cold = missing.filter(symbol => !prices.has(symbol)).sort()
    const expired = missing.filter(symbol => (prices.get(symbol)?.expiresAt ?? Infinity) <= now).sort()
    // Give new symbols priority and rotate through a stable request instead of
    // trying the same alphabetical prefix when the provider is at capacity.
    const { rpm, total } = marketQuota("price")
    const foreground = Math.min(rpm, total, 24)
    const candidates = [cold, expired].flatMap(keys => {
        if (!keys.length) return []
        const hash = createHash("sha256").update(keys.join(",")).digest().readUInt32BE(0)
        const start = (Math.floor(now / 60) * foreground + hash) % keys.length
        return [...keys.slice(start), ...keys.slice(0, start)]
    })
    // The database arbitrates the rolling budget across sessions. Leave a
    // per-request ceiling below the acquisition layer’s in-flight limit.
    const retryBySymbol = new Map<string, number>()
    await Promise.all(candidates.slice(0, foreground).map(async symbol => {
        try {
            const reading = await market.displayPrice(symbol)
            if (reading && reading.fetchedAt >= (prices.get(symbol)?.fetchedAt ?? 0)) prices.set(symbol, reading)
            if (reading?.retryAt) retryBySymbol.set(symbol, reading.retryAt)
        } catch (error) {
            if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
            if (error.retryAt || error.cooldown > 0) retryBySymbol.set(symbol, error.retryAt ?? Date.now() / 1000 + error.cooldown)
        }
    }))
    const retryAt = Math.min(...retryBySymbol.values())
    return { quotes, admitted, prices, listings, knownNames, retryAt: Number.isFinite(retryAt) ? retryAt : undefined }
}
