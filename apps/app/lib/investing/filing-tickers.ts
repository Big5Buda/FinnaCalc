import { secJson } from "../sec"
import { equitySymbol } from "../market-provider/contracts"

type Position = { cusip?: string; name: string; titleOfClass: string | null; ordinaryShares: boolean }
type Issuer = { cik: number; name: string; symbol: string; exchange: string | null }
const US_EXCHANGES = new Set(["NYSE", "NASDAQ", "NYSE AMERICAN", "NYSE ARCA", "CBOE", "IEX", "MEMX"])

// Share-class and abbreviated 13F identifiers confirmed by the issuer or
// another SEC filing. The exchange directory still confirms the live listing.
// Alphabet: SEC cheveddenalphabet041621-14a8, p. 78.
// Bank of America / Occidental: SEC N-PORT accession 0000940400-26-041054.
const CUSIP_IDENTITIES: Record<string, { cik: number; symbol: string }> = {
    "02079K305": { cik: 1652044, symbol: "GOOGL" },
    "02079K107": { cik: 1652044, symbol: "GOOG" },
    "060505104": { cik: 70858, symbol: "BAC" },
    "674599105": { cik: 797468, symbol: "OXY" },
}

function issuerKey(value: string): string {
    return value.toUpperCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim()
        .replace(/\bINCORPORATED$/, "INC").replace(/\bCORPORATION$/, "CORP")
        .replace(/\bCOMPANY$/, "CO")
}

async function exchangeIssuers(): Promise<Issuer[]> {
    const result = await secJson<{ fields?: unknown; data?: unknown }>(
        "https://www.sec.gov/files/company_tickers_exchange.json", 21600
    )
    if (result.status !== "ok" || !Array.isArray(result.data.fields) || !Array.isArray(result.data.data)) return []
    const { fields, data } = result.data
    const indexes = ["cik", "name", "ticker", "exchange"].map(field => fields.indexOf(field))
    if (indexes.includes(-1)) return []
    const [cikColumn, nameColumn, tickerColumn, exchangeColumn] = indexes
    return data.flatMap((row: unknown) => {
        if (!Array.isArray(row)) return []
        const cik = row[cikColumn]
        const name = row[nameColumn]
        const reportedTicker = row[tickerColumn]
        const exchange = row[exchangeColumn]
        if (!Number.isInteger(cik) || typeof name !== "string" || typeof reportedTicker !== "string") return []
        const symbol = equitySymbol(reportedTicker.replace(/\./g, "-"))
        if (!symbol) return []
        return [{ cik, name, symbol, exchange: typeof exchange === "string" ? exchange.trim().toUpperCase() : null }]
    })
}

export async function verifiedFilingListings(symbols: string[]): Promise<{ symbol: string; name: string }[]> {
    const requested = new Map(symbols.map(symbol => [symbol.replace(/\./g, "-"), symbol]))
    const listed = new Map<string, { symbol: string; name: string }>()
    const ambiguous = new Set<string>()
    for (const row of await exchangeIssuers()) {
        const symbol = requested.get(row.symbol)
        if (!symbol || !row.exchange || !US_EXCHANGES.has(row.exchange)) continue
        const prior = listed.get(symbol)
        if (prior && issuerKey(prior.name) !== issuerKey(row.name)) ambiguous.add(symbol)
        listed.set(symbol, { symbol, name: row.name })
    }
    return [...listed.values()].filter(row => !ambiguous.has(row.symbol))
}

export async function filingTickers(positions: Iterable<Position>): Promise<Map<string, string>> {
    const exactPositions = new Map<string, { cik: number; symbol: string }>()
    const occurrences = new Map<string, number>()
    const names = new Set<string>()
    for (const position of positions) {
        const cusip = position.cusip?.toUpperCase()
        const exact = cusip ? CUSIP_IDENTITIES[cusip] : undefined
        if (cusip && exact && position.ordinaryShares) exactPositions.set(cusip, exact)
        const key = issuerKey(position.name)
        occurrences.set(key, (occurrences.get(key) ?? 0) + 1)
        if (position.ordinaryShares && isCommonClass(position.titleOfClass)) names.add(key)
    }
    for (const key of names) if (occurrences.get(key) !== 1) names.delete(key)
    if (!names.size && !exactPositions.size) return new Map()

    const issuers = new Map<string, Issuer[]>()
    const securities = new Map<number, Set<string>>()
    const exactListings = new Set<string>()
    for (const listed of await exchangeIssuers()) {
        if (listed.exchange && US_EXCHANGES.has(listed.exchange)) {
            exactListings.add(`${listed.cik}:${listed.symbol}`)
        }
        const issued = securities.get(listed.cik) ?? new Set<string>()
        issued.add(listed.symbol)
        securities.set(listed.cik, issued)
        const key = issuerKey(listed.name)
        if (names.has(key)) issuers.set(key, [...(issuers.get(key) ?? []), listed])
    }
    const result = new Map([...issuers].flatMap(([key, rows]) => {
        const [row] = rows
        return rows.length === 1 && row.exchange && US_EXCHANGES.has(row.exchange) && securities.get(row.cik)?.size === 1
            ? [[key, row.symbol] as const] : []
    }))
    for (const [cusip, identity] of exactPositions) {
        if (exactListings.has(`${identity.cik}:${identity.symbol}`)) result.set(`CUSIP:${cusip}`, identity.symbol)
    }
    return result
}

export function tickerForFilingPosition(position: Position, tickers: Map<string, string>): string | null {
    if (!position.ordinaryShares) return null
    const cusip = position.cusip?.toUpperCase()
    if (cusip && CUSIP_IDENTITIES[cusip]) return tickers.get(`CUSIP:${cusip}`) ?? null
    return isCommonClass(position.titleOfClass) ? tickers.get(issuerKey(position.name)) ?? null : null
}

function isCommonClass(title: string | null): boolean {
    return /^(?:COM|COMMON|COMMON STOCK|ORDINARY SHARES)$/i.test(title ?? "")
}
