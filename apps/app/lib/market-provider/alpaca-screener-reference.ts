import { fundamentalsFrom } from "../investing/fundamentals"
import type { ScreenerReference } from "./alpaca-screener"

type ListedEquity = Pick<ScreenerReference, "symbol" | "fund" | "fundRank" | "referencePriceUsd"> & {
    cik: string
    shareBasis:
        | { kind: "verified-single-class" }
        | { kind: "verified-listed-units"; count: number; asOf: string }
}

/** Reuse the Key Stats calculation on locally available SEC Company Facts. */
export function screenerReferenceFromFacts(
    equity: ListedEquity,
    companyFacts: unknown,
    asOf: Date,
): ScreenerReference | null {
    if (!Number.isFinite(equity.referencePriceUsd) || equity.referencePriceUsd <= 0) return null
    if (companyFacts !== null && (typeof companyFacts !== "object"
        || !("cik" in companyFacts) || !/^\d{1,10}$/.test(equity.cik)
        || String(companyFacts.cik).padStart(10, "0") !== equity.cik.padStart(10, "0"))) {
        throw new Error("SEC filing does not match the listed equity")
    }
    const filings = companyFacts === null ? null : fundamentalsFrom(companyFacts, null, asOf)
    const basis = equity.shareBasis
    const shares = basis.kind === "verified-listed-units" ? basis.count : filings?.sharesOutstanding
    const sharesAsOf = basis.kind === "verified-listed-units" ? basis.asOf : filings?.sharesAsOf
    if (typeof shares !== "number" || !Number.isSafeInteger(shares) || shares <= 0 || !sharesAsOf
        || !/^\d{4}-\d{2}-\d{2}$/.test(sharesAsOf) || sharesAsOf > asOf.toISOString().slice(0, 10)) return null
    return {
        symbol: equity.symbol, fund: equity.fund, fundRank: equity.fundRank,
        referencePriceUsd: equity.referencePriceUsd,
        sharesOutstanding: shares,
        sharesAsOf,
        // Key Stats issuer EPS is only reused when the quoted share is on the
        // issuer's EPS basis. A verified share count alone doesn't establish it.
        epsTtmUsd: basis.kind === "verified-single-class" ? filings?.epsTTM ?? null : null,
    }
}
