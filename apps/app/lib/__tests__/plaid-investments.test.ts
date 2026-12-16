import { expect, it } from "vitest"
import { activityWindow, mapHolding, mapSecurity, readInvestmentActivityPages } from "../plaid-investments"

const now = Date.parse("2026-12-15T12:00:00Z")

it("defaults to the last 90 days and validates the window", () => {
    expect(activityWindow(undefined, undefined, now)).toEqual({ startDate: "2026-09-16", endDate: "2026-12-15" })
    expect(activityWindow("2024-12-14", "2026-12-15", now)).toBeNull() // 731 days
    expect(activityWindow("2024-12-15", "2026-12-14", now)).toEqual({ startDate: "2024-12-15", endDate: "2026-12-14" })
    expect(activityWindow("2026-12-10", "2026-12-01", now)).toBeNull()
    expect(activityWindow(undefined, "2026-12-16", now)).toBeNull()
    expect(activityWindow("2026-02-30", undefined, now)).toBeNull()
    expect(activityWindow(20261201, undefined, now)).toBeNull()
})

function txn(id: string) {
    return { investment_transaction_id: id, account_id: "a", security_id: null, date: "2026-12-01", name: "x", quantity: 0, amount: 1, price: 0, fees: null, type: "cash", subtype: "dividend", iso_currency_code: null, unofficial_currency_code: null } as any
}

it("reads every page and merges securities", async () => {
    const calls: [number, number][] = []
    const result = await readInvestmentActivityPages(async (offset, count) => {
        calls.push([offset, count])
        const rows = offset === 0 ? Array.from({ length: 500 }, (_, i) => txn("t" + i)) : [txn("last")]
        return { investment_transactions: rows, total_investment_transactions: 501, accounts: [], securities: [{ security_id: offset === 0 ? "s1" : "s2" } as any] }
    })
    expect(calls).toEqual([[0, 500], [500, 500]])
    expect(result.investment_transactions).toHaveLength(501)
    expect(result.securities.map((s) => s.security_id)).toEqual(["s1", "s2"])
})
it("fails rather than return a partial history", async () => {
    await expect(readInvestmentActivityPages(async (offset) => ({
        investment_transactions: offset === 0 ? [txn("a")] : [], total_investment_transactions: 2, accounts: [], securities: [],
    }))).rejects.toThrow("activity_incomplete")
    let total = 2
    await expect(readInvestmentActivityPages(async (offset) => ({
        investment_transactions: [txn("t" + offset)], total_investment_transactions: total++, accounts: [], securities: [],
    }))).rejects.toThrow("activity_changed")
})
it("never manufactures cost basis, price or currency", () => {
    expect(mapHolding({ account_id: "a", security_id: "s", institution_price: 5, institution_value: 50, cost_basis: null, quantity: 10, iso_currency_code: null, unofficial_currency_code: null })).toEqual({
        accountId: "a", securityId: "s", quantity: 10, institutionPrice: 5, institutionPriceAsOf: null,
        institutionValue: 50, costBasis: null, currency: null, unofficialCurrency: null,
    })
    expect(mapSecurity({ security_id: "s", name: null, ticker_symbol: null, type: null, close_price: null, close_price_as_of: null, iso_currency_code: null, unofficial_currency_code: null, is_cash_equivalent: null } as any))
        .toMatchObject({ name: null, closePrice: null, currency: null, isCashEquivalent: null })
})
