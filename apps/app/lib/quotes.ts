import { MarketUnavailable } from "./market-provider/acquisition"
import { admittedEquities, isCryptoSymbol, productionMarket, quoteReadings, readingIsCurrent } from "./market-provider/production"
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

function liveQuote(reading: QuoteReading, name: string | null, now: number): LiveQuote {
    const { price, observedAt, previousClose } = reading.observation
    const isStale = !readingIsCurrent(reading, now)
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

/** Display-only prices carry fetch time and no market observation or day change. */
export async function fetchDisplayQuotes(symbols: string[]) {
    const { quotes, admitted, listings, knownNames } = await fetchQuotes(symbols, "none")
    const missing = [...admitted].filter(symbol => quotes.get(symbol)?.isStale !== false)
    const market = productionMarket()
    const cached = await market.cachedDisplayPrices(missing)
    const prices = new Map(missing.flatMap((symbol, index) => {
        const reading = cached[index]
        return reading ? [[symbol, reading] as const] : []
    }))
    const cold = missing.filter(symbol => !prices.has(symbol))
    // The shared database arbitrates concurrent sessions and enforces eight
    // vendor price claims per rolling minute. Each request is single-ticker.
    await Promise.all(cold.slice(0, 8).map(async symbol => {
        try {
            const reading = await market.displayPrice(symbol)
            if (reading) prices.set(symbol, reading)
        } catch (error) {
            if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
        }
    }))
    return { quotes, admitted, prices, listings, knownNames }
}
