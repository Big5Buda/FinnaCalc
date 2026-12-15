import { secJson } from "../sec"
import { equitySymbol, type MarketListing } from "../market-provider/contracts"
import { marketReference } from "../market-provider/production"

type Position = { name: string; titleOfClass: string | null; ordinaryShares: boolean }

function issuerKey(value: string): string {
    return value.toUpperCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim()
        .replace(/\bINCORPORATED$/, "INC").replace(/\bCORPORATION$/, "CORP")
        .replace(/\bCOMPANY$/, "CO")
}

export async function filingTickers(positions: Iterable<Position>): Promise<Map<string, string>> {
    const occurrences = new Map<string, number>()
    const names = new Set<string>()
    for (const position of positions) {
        const key = issuerKey(position.name)
        occurrences.set(key, (occurrences.get(key) ?? 0) + 1)
        if (position.ordinaryShares && isCommonClass(position.titleOfClass)) names.add(key)
    }
    for (const key of names) if (occurrences.get(key) !== 1) names.delete(key)
    if (!names.size) return new Map()

    const sec = await secJson<Record<string, { title: string; ticker: string; cik_str: number }>>(
        "https://www.sec.gov/files/company_tickers.json", 604800
    )
    if (sec.status !== "ok") return new Map()

    const issuers = new Map<string, Set<string>>()
    const securities = new Map<number, Set<string>>()
    for (const company of Object.values(sec.data)) {
        const symbol = equitySymbol(company.ticker)
        if (!symbol) continue
        const issued = securities.get(company.cik_str) ?? new Set<string>()
        issued.add(symbol)
        securities.set(company.cik_str, issued)
        const key = issuerKey(company.title)
        if (!names.has(key)) continue
        const matches = issuers.get(key) ?? new Set<string>()
        matches.add(symbol)
        issuers.set(key, matches)
    }
    const ambiguous = new Set([...securities.values()].filter(group => group.size > 1).flatMap(group => [...group]))
    const candidates = [...issuers].flatMap(([key, symbols]) => {
        const [symbol] = symbols
        return symbols.size === 1 && !ambiguous.has(symbol) ? [[key, symbol] as const] : []
    })
    if (!candidates.length) return new Map()

    try {
        const listed = new Set<string>()
        for (let start = 0; start < candidates.length; start += 100) {
            const rows = await marketReference(candidates.slice(start, start + 100).map(([, symbol]) => symbol))
            for (const row of rows) {
                if (isListedFilingSecurity(row)) listed.add(row.symbol)
            }
        }
        return new Map(candidates.filter(([, symbol]) => listed.has(symbol)))
    } catch {
        return new Map()
    }
}

export function tickerForFilingPosition(position: Position, tickers: Map<string, string>): string | null {
    return position.ordinaryShares && isCommonClass(position.titleOfClass)
        ? tickers.get(issuerKey(position.name)) ?? null
        : null
}

function isCommonClass(title: string | null): boolean {
    return /^(?:COM|COMMON|COMMON STOCK|ORDINARY SHARES)$/i.test(title ?? "")
}

const US_LISTING_EXCHANGES = new Set(["XNYS", "XNAS", "XASE", "ARCX", "XNGS", "XNCM", "XNMS", "BATS", "IEXG"])

export function isListedFilingSecurity(listing: MarketListing): boolean {
    return US_LISTING_EXCHANGES.has(listing.exchange)
        && ["COMMON_STOCK", "STOCK", "ETF", "ADR"].includes(listing.assetType.toUpperCase())
}
