import type { Holding, InvestmentAccount, InvestmentTransaction, InvestmentsTransactionsGetResponse, Security } from "plaid"
import { getPlaidClient } from "./plaid"
import type { PlaidItem } from "./plaid-items"
import { plaidReadStatus } from "./plaid-surfaces"

/**
 * Read-only Investments mapping. Every field is Plaid's value or null: a
 * missing cost basis, price, fee or currency is never replaced by a
 * plausible number, "USD", or a value derived from something else (house
 * rule 1). Nothing here computes returns.
 */

type ActivityPage = Pick<InvestmentsTransactionsGetResponse, "investment_transactions" | "total_investment_transactions" | "accounts" | "securities">

export const MAX_ACTIVITY_SPAN_DAYS = 730
export const DEFAULT_ACTIVITY_DAYS = 90
const PAGE_SIZE = 500

/** Every page Plaid currently holds for the window, or an error; never a silent partial list. */
export async function readInvestmentActivityPages(
    fetchPage: (offset: number, count: number) => Promise<ActivityPage>,
): Promise<ActivityPage> {
    const transactions: InvestmentTransaction[] = []
    const seen = new Set<string>()
    let accounts: InvestmentAccount[] = []
    let securities: Security[] = []
    let expected: number | undefined
    do {
        const page = await fetchPage(transactions.length, PAGE_SIZE)
        const total = page.total_investment_transactions
        if (!Number.isSafeInteger(total) || total < 0) throw new Error("invalid_activity_count")
        if (expected !== undefined && total !== expected) throw new Error("activity_changed")
        if (expected === undefined) accounts = page.accounts
        const known = new Set(securities.map((s) => s.security_id))
        securities = securities.concat(page.securities.filter((s) => !known.has(s.security_id)))
        expected = total
        if (page.investment_transactions.length === 0 && transactions.length < expected) throw new Error("activity_incomplete")
        for (const transaction of page.investment_transactions) {
            if (seen.has(transaction.investment_transaction_id)) throw new Error("activity_changed")
            seen.add(transaction.investment_transaction_id)
            transactions.push(transaction)
        }
        if (transactions.length > expected) throw new Error("activity_inconsistent")
    } while (transactions.length < expected)
    return { investment_transactions: transactions, total_investment_transactions: expected, accounts, securities }
}

export function mapInvestmentAccount(a: InvestmentAccount) {
    return {
        accountId: a.account_id,
        name: a.official_name || a.name || null,
        mask: a.mask ?? null,
        type: (a.type as string | undefined) ?? null,
        subtype: (a.subtype as string | null | undefined) ?? null,
        current: a.balances?.current ?? null,
        available: a.balances?.available ?? null,
        currency: a.balances?.iso_currency_code ?? null,
        unofficialCurrency: a.balances?.unofficial_currency_code ?? null,
    }
}

export function mapHolding(h: Holding) {
    return {
        accountId: h.account_id,
        securityId: h.security_id,
        quantity: h.quantity ?? null,
        institutionPrice: h.institution_price ?? null,
        institutionPriceAsOf: h.institution_price_as_of ?? null,
        institutionValue: h.institution_value ?? null,
        costBasis: h.cost_basis ?? null,
        currency: h.iso_currency_code ?? null,
        unofficialCurrency: h.unofficial_currency_code ?? null,
    }
}

export function mapSecurity(s: Security) {
    return {
        securityId: s.security_id,
        name: s.name ?? null,
        tickerSymbol: s.ticker_symbol ?? null,
        type: s.type ?? null,
        subtype: s.subtype ?? null,
        isCashEquivalent: s.is_cash_equivalent ?? null,
        closePrice: s.close_price ?? null,
        closePriceAsOf: s.close_price_as_of ?? null,
        currency: s.iso_currency_code ?? null,
        unofficialCurrency: s.unofficial_currency_code ?? null,
    }
}

export function mapInvestmentTransaction(t: InvestmentTransaction) {
    return {
        investmentTransactionId: t.investment_transaction_id,
        accountId: t.account_id,
        securityId: t.security_id ?? null,
        date: t.date,
        name: t.name ?? null,
        type: (t.type as string | undefined) ?? null,
        subtype: (t.subtype as string | undefined) ?? null,
        quantity: t.quantity ?? null,
        price: t.price ?? null,
        amount: t.amount ?? null,
        fees: t.fees ?? null,
        currency: t.iso_currency_code ?? null,
        unofficialCurrency: t.unofficial_currency_code ?? null,
    }
}

export interface ActivityWindow { startDate: string; endDate: string }

function isoDay(value: string): number | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
    const ms = Date.parse(value + "T00:00:00Z")
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : null
}

/** Validates the requested window; null means 400. */
export function activityWindow(startDate: unknown, endDate: unknown, now = Date.now()): ActivityWindow | null {
    const today = new Date(now).toISOString().slice(0, 10)
    const end = endDate === undefined ? today : typeof endDate === "string" ? endDate : null
    if (end === null) return null
    const endMs = isoDay(end)
    if (endMs === null || end > today) return null
    const start = startDate === undefined
        ? new Date(endMs - DEFAULT_ACTIVITY_DAYS * 86_400_000).toISOString().slice(0, 10)
        : typeof startDate === "string" ? startDate : null
    if (start === null) return null
    const startMs = isoDay(start)
    if (startMs === null || startMs > endMs || (endMs - startMs) / 86_400_000 > MAX_ACTIVITY_SPAN_DAYS) return null
    return { startDate: start, endDate: end }
}

type PartStatus = ReturnType<typeof plaidReadStatus>["status"] | "ok"

/** One Item's holdings and activity. Each part fails or is pending on its own. */
export async function readInvestmentsItem(item: PlaidItem, window: ActivityWindow, signal: AbortSignal) {
    const client = getPlaidClient()
    const [holdings, activity] = await Promise.allSettled([
        client.investmentsHoldingsGet({ access_token: item.accessToken }, { signal }).then((r) => r.data),
        readInvestmentActivityPages(async (offset, count) => (await client.investmentsTransactionsGet({
            access_token: item.accessToken,
            start_date: window.startDate,
            end_date: window.endDate,
            options: { count, offset },
        }, { signal })).data),
    ])
    const holdingsFailure = holdings.status === "rejected" ? plaidReadStatus(holdings.reason) : null
    const activityFailure = activity.status === "rejected" ? plaidReadStatus(activity.reason) : null
    const holdingsData = holdings.status === "fulfilled" ? holdings.value : null
    const activityData = activity.status === "fulfilled" ? activity.value : null

    const accounts = holdingsData?.accounts ?? activityData?.accounts ?? []
    const securities = new Map<string, Security>()
    for (const s of [...(holdingsData?.securities ?? []), ...(activityData?.securities ?? [])]) {
        if (!securities.has(s.security_id)) securities.set(s.security_id, s)
    }
    const holdingsStatus: PartStatus = holdingsFailure?.status ?? "ok"
    const activityStatus: PartStatus = activityFailure?.status ?? "ok"
    return {
        itemId: item.itemId,
        institution: item.institution,
        holdingsStatus,
        ...(holdingsFailure?.code ? { holdingsCode: holdingsFailure.code } : {}),
        activityStatus,
        ...(activityFailure?.code ? { activityCode: activityFailure.code } : {}),
        accounts: accounts.map(mapInvestmentAccount),
        holdings: (holdingsData?.holdings ?? []).map(mapHolding),
        securities: [...securities.values()].map(mapSecurity),
        transactions: (activityData?.investment_transactions ?? []).map(mapInvestmentTransaction),
        totalTransactions: activityData ? activityData.total_investment_transactions : null,
    }
}
