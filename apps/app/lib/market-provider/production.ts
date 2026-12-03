import { equityClock, equityCloseMinute, isClosingObservation } from "./equity-sessions"
import { createHash } from "node:crypto"
import { companyNames } from "../investing/names"
import { MarketUnavailable, marketDatabase } from "./acquisition"
import { equitySymbol, type MarketListing } from "./contracts"
import { FinazonMarket, finazonQuoteTTL, finazonTicker, preferredReading, type QuoteReading } from "./finazon"
import { currentMarketObservation } from "./market-wire"

let instance: FinazonMarket | undefined
export function productionMarket(): FinazonMarket {
    return instance ??= new FinazonMarket()
}

export async function marketReference(symbols: string[], search: string | null = null): Promise<MarketListing[]> {
    const rpc = marketDatabase()
    if (!rpc) throw new MarketUnavailable("configuration")
    return (await rpc("market_reference", { p_symbols: symbols, p_search: search })) as MarketListing[]
}

export async function admittedEquities(requested: string[]) {
    const normalized = [...new Set(requested.map(equitySymbol).filter((symbol): symbol is string => !!symbol))]
    const catalog = await marketReference([...new Set(normalized.map(finazonTicker))])
    const byTicker = new Map(catalog.map(row => [row.symbol, row]))
    const listings = new Map(normalized.flatMap(symbol => {
        const row = byTicker.get(finazonTicker(symbol))
        return row ? [[symbol, row] as const] : []
    }))
    const missing = normalized.filter(symbol => !listings.has(symbol))
    const company = await companyNames(missing.map(finazonTicker))
    const knownNames = Object.fromEntries(missing.flatMap(symbol => {
        const name = company[finazonTicker(symbol)]
        return name ? [[symbol, name]] : []
    }))
    const admitted = normalized.filter(symbol => listings.has(symbol) || Object.hasOwn(knownNames, symbol))
    return { admitted, listings, knownNames }
}

export function isCryptoSymbol(symbol: string): boolean {
    return symbol.includes("/") || ["USD", "USDT", "USDC", "BTC"].some(
        quote => symbol.endsWith(quote) && symbol.length > quote.length + 1 && !symbol.includes("."),
    )
}

export function readingIsCurrent(reading: QuoteReading, now: number): boolean {
    return reading.expiresAt > now / 1000 && currentMarketObservation(reading.observation, now)
        && (finazonQuoteTTL(now) > 60 || now - Date.parse(reading.observation.observedAt) <= 15 * 60_000)
}

// A proved terminal regular-session bar stays meaningful after closing.
// This lease is display-only and never supplies untimestamped price to valuation.
export function displayChartReading(reading: QuoteReading, now: number): QuoteReading | null {
    if (reading.basis !== "chart-close" || reading.observation.previousClose === null) return null
    const observed = Date.parse(reading.observation.observedAt)
    if (!Number.isFinite(observed) || observed > reading.fetchedAt * 1000 + 1000) return null
    if (isClosingObservation(observed, now) && reading.fetchedAt + 1800 > now / 1000) {
        return { ...reading, expiresAt: reading.fetchedAt + 1800 }
    }
    const current = equityClock(now), close = equityCloseMinute(current.day)
    return close !== null && current.minute < close && equityClock(observed).day === current.day
        && readingIsCurrent(reading, now) ? reading : null
}

type Reader = Pick<FinazonMarket, "cachedReadings" | "snapshot" | "minuteClose">
type Refresh = "single" | "batch" | "none"

export async function quoteReadings(provider: Reader, symbols: string[], refresh: Refresh, now = Date.now()) {
    const readings = await provider.cachedReadings(symbols)
    const bySymbol = new Map<string, QuoteReading>()
    readings.forEach((reading, index) => { if (reading) bySymbol.set(symbols[index], reading) })
    const missing = symbols.filter(symbol => {
        const reading = bySymbol.get(symbol)
        return !reading || !readingIsCurrent(reading, now) || (refresh === "single" && reading.basis !== "snapshot")
    }).sort()
    if (refresh === "none" || !missing.length) return bySymbol
    // Rotate equally across a stable request set instead of always favoring
    // alphabetical symbols. The durable budget also bounds overlapping sets
    // arriving from different clients and hosts.
    const bucket = Math.floor(now / 60_000)
    const offset = (bucket + createHash("sha256").update(missing.join(",")).digest().readUInt32BE(0)) % missing.length
    const choose = missing[offset]
    async function attempt(read: (ticker: string) => Promise<QuoteReading | null>) {
        try { return await read(choose) }
        catch (error) {
            if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
            return null
        }
    }
    const current = bySymbol.get(choose) ?? null
    const snapshot = refresh === "single" ? await attempt(ticker => provider.snapshot(ticker)) : null
    const serveMinutes = refresh === "batch" || (!snapshot && (!current || !readingIsCurrent(current, now)))
    const minute = serveMinutes ? await attempt(ticker => provider.minuteClose(ticker)) : null
    const reading = preferredReading(snapshot ?? current, minute ?? current, now)
    if (reading) bySymbol.set(choose, reading)
    return bySymbol
}

export async function warmReferencePages(fromPage: number) {
    const market = productionMarket()
    const rpc = marketDatabase()
    if (!rpc || !market.configured) throw new MarketUnavailable("configuration")
    if (!Number.isInteger(fromPage) || fromPage < 0 || fromPage > 63) throw new MarketUnavailable("unsupported")
    const configured = String(process.env.FINAZON_CACHE_RETENTION_SECONDS ?? "129600")
    const seconds = /^\d+$/.test(configured) ? Math.min(172800, Number(configured)) : 129600
    if (!seconds) throw new MarketUnavailable("configuration")
    const rows = await market.catalogPage(fromPage)
    const written = await rpc("market_reference_ingest", { p_rows: rows, p_retention: seconds }) as number
    return { written, nextPage: rows.length > 0 && fromPage < 63 ? fromPage + 1 : null }
}
