export type BarTimeframe = "1Min" | "5Min" | "15Min" | "30Min" | "1Hour" | "1Day" | "1Week" | "1Month"
export type BarAdjustment = "split" | "all"

export type MarketBar = { t: string; o: number; h: number; l: number; c: number; v: number }
export type MarketObservation = {
    price: number
    observedAt: string
    previousClose: number | null
    open: number | null
    high: number | null
    low: number | null
    volume: number | null
    low52: number | null
    high52: number | null
}
export type MarketListing = { symbol: string; name: string; exchange: string; assetType: string }

export interface EquityMarketData {
    observation(symbol: string): Promise<MarketObservation | null>
    candles(symbol: string, timeframe: BarTimeframe, start: Date, rows: number, adjustment: BarAdjustment): Promise<MarketBar[]>
}

export function equitySymbol(raw: string): string | null {
    const symbol = raw.trim().toUpperCase()
    return /^[A-Z][A-Z0-9]{0,6}(?:[.-][A-Z0-9]{1,3})?$/.test(symbol) ? symbol : null
}

export function numeric(value: unknown): number | null {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
}

export function positive(value: unknown): number | null {
    const number = numeric(value)
    return number !== null && number > 0 ? number : null
}

export function epoch(value: unknown, unit: "seconds" | "milliseconds", now = Date.now()): string | null {
    const number = positive(value)
    if (number === null) return null
    const ms = unit === "seconds" ? number * 1000 : number
    return ms >= Date.UTC(1970, 0, 2) && ms <= now + 5 * 60_000 ? new Date(ms).toISOString() : null
}

/** Conservative regular-session comparison. A weekday exchange holiday
 * needs an authoritative session/calendar reading, not a guessed close. */
export function previousWeekday(date: string): string | null {
    const utc = new Date(date + "T12:00:00Z")
    if (!Number.isFinite(utc.getTime())) return null
    do { utc.setUTCDate(utc.getUTCDate() - 1) } while (utc.getUTCDay() === 0 || utc.getUTCDay() === 6)
    return utc.toISOString().slice(0, 10)
}
