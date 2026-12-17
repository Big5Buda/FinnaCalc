import { beforeEach, expect, it, vi } from "vitest"
import type { NextRequest } from "next/server"
import type { TransactionsGetRequest } from "plaid"

const mocks = vi.hoisted(() => ({ user: vi.fn(), gate: vi.fn(), load: vi.fn(), link: vi.fn(), transactionsGet: vi.fn(), institutionsGetById: vi.fn() }))
vi.mock("@/lib/plaid", () => ({
    isPlaidConfigured: () => true,
    getPlaidClient: () => ({ transactionsGet: mocks.transactionsGet, institutionsGetById: mocks.institutionsGetById }),
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.user }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: mocks.gate }))
vi.mock("@/lib/plaid-items", async original => ({
    ...await original<typeof import("@/lib/plaid-items")>(), loadItems: mocks.load,
}))
vi.mock("@/lib/plaid-bank-link", () => ({ linkBankForUser: mocks.link }))
import { POST } from "../route"

const olderDate = "2020-02-29"
const first = { itemId: "first", accessToken: "first-token", institution: "First Bank" }
const second = { itemId: "second", accessToken: "second-token", institution: "Second Bank" }
const pending = { response: { data: { error_code: "PRODUCT_NOT_READY" } } }

function request(body?: unknown) {
    return new Request("https://app.example/api/plaid/transactions", {
        method: "POST", body: body ? JSON.stringify(body) : undefined,
    }) as NextRequest
}

function page(req: TransactionsGetRequest, total: number, merchant = "Merchant") {
    const accountId = req.access_token + "-account"
    const offset = req.options?.offset ?? 0
    const count = req.options?.count ?? 500
    const date = offset === 0 ? new Date().toISOString().slice(0, 10) : olderDate
    const transactions = date < req.start_date ? [] : Array.from({ length: Math.min(count, total - offset) }, (_, i) => ({
        date,
        merchant_name: merchant,
        name: "Provider name",
        amount: 42,
        personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES" },
        iso_currency_code: "CAD",
        account_id: accountId,
        transaction_id: `${accountId}-${offset + i}`,
        pending: false,
    }))
    return { data: {
        transactions,
        total_transactions: total,
        accounts: [{ account_id: accountId, name: "Chequing", balances: { current: 123, available: 121, iso_currency_code: "CAD" } }],
    } }
}

beforeEach(() => {
    vi.resetAllMocks()
    mocks.user.mockResolvedValue("account-a")
    mocks.gate.mockResolvedValue(null)
    mocks.load.mockResolvedValue([first])
    mocks.link.mockResolvedValue(second.itemId)
})

it("only publishes US country evidence from an exact, unambiguous Plaid institution match", async () => {
    mocks.load.mockResolvedValue([first, second])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => {
        const item = input.access_token === first.accessToken ? first : second
        const response = page(input, 501)
        return { data: { ...response.data, item: { item_id: item.itemId, institution_id: `ins-${item.itemId}` } } }
    })
    mocks.institutionsGetById.mockImplementation(async ({ institution_id }) => ({
        data: { institution: { institution_id, country_codes: institution_id === "ins-first" ? ["US"] : ["US", "CA"] } },
    }))
    const result = await (await POST(request())).json()
    expect(result.accounts).toHaveLength(2)
    expect(result.accounts[0]).toMatchObject({ accountId: "first-token-account", institutionCountryCode: "US", reportedCurrency: "CAD" })
    expect(result.accounts[1]).not.toHaveProperty("institutionCountryCode")
    expect(mocks.institutionsGetById.mock.calls.map(([input]) => input)).toEqual([
        { institution_id: "ins-first", country_codes: ["US"] },
        { institution_id: "ins-second", country_codes: ["US"] },
    ])
})

it("keeps the bank snapshot when institution metadata is unavailable and skips lookup for USD-only Items", async () => {
    mocks.load.mockResolvedValue([first, second])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => {
        const item = input.access_token === first.accessToken ? first : second
        const { data } = page(input, 1)
        if (item === second) {
            data.transactions[0].iso_currency_code = "USD"
            data.accounts[0].balances.iso_currency_code = "USD"
        }
        return { data: { ...data, item: { item_id: item.itemId, institution_id: `ins-${item.itemId}` } } }
    })
    mocks.institutionsGetById.mockRejectedValue(new Error("Institution lookup unavailable"))
    const response = await POST(request())
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.transactions).toHaveLength(2)
    expect(result.accounts).toHaveLength(2)
    expect(result.accounts.every((account: object) => !("institutionCountryCode" in account))).toBe(true)
    expect(mocks.institutionsGetById).toHaveBeenCalledTimes(1)
    expect(mocks.institutionsGetById).toHaveBeenCalledWith({ institution_id: "ins-first", country_codes: ["US"] }, expect.anything())
})

it("verifies identity and budgeting access before reading any bank", async () => {
    mocks.user.mockResolvedValueOnce(null)
    expect((await POST(request())).status).toBe(401)
    mocks.gate.mockResolvedValueOnce(Response.json({ error: "Upgrade required" }, { status: 403 }))
    expect((await POST(request())).status).toBe(403)
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.transactionsGet).not.toHaveBeenCalled()
})

it("reads every page past 90 and 730 days for an older Item with no stored link date", async () => {
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => page(input, 1001))
    const response = await POST(request())
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.transactions).toHaveLength(1001)
    expect(new Set(result.transactions.map((row: { transactionId: string }) => row.transactionId)).size).toBe(1001)
    expect(result.transactions.at(-1)).toMatchObject({
        transactionId: "first-token-account-1000", date: olderDate, amount: 42, name: "Merchant",
        currency: "CAD", reportedCurrency: "CAD", category: "FOOD_AND_DRINK",
        detailedCategory: "FOOD_AND_DRINK_GROCERIES", providerName: "Provider name", pending: false,
    })
    expect(result.accounts).toEqual([expect.objectContaining({
        accountId: "first-token-account", institution: "First Bank", current: 123, available: 121, reportedCurrency: "CAD",
    })])
    expect(mocks.transactionsGet.mock.calls.map(([input]) => input)).toEqual([0, 500, 1000].map(offset => ({
        access_token: first.accessToken, start_date: "1970-01-01", end_date: result.asOf.slice(0, 10), options: { offset, count: 500 },
    })))
    expect(mocks.link).not.toHaveBeenCalled()
})

it("streams an ordinary JSON response beyond the buffered platform limit for multiple banks", async () => {
    mocks.load.mockResolvedValue([first, second])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => page(input, 5001, "A".repeat(300)))
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const reader = response.body!.getReader()
    const firstChunk = await reader.read()
    expect(new TextDecoder().decode(firstChunk.value)).toBe('{"transactions":[')
    const remaining = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const next = await reader.read()
            if (next.done) controller.close()
            else controller.enqueue(next.value)
        },
    })
    const rest = await new Response(remaining).text()
    const raw = new TextDecoder().decode(firstChunk.value) + rest
    expect(Buffer.byteLength(raw)).toBeGreaterThan(4_500_000)
    const result = JSON.parse(raw)
    expect(result.transactions).toHaveLength(10002)
    expect(result.accounts.map((account: { institution: string }) => account.institution)).toEqual(["First Bank", "Second Bank"])
    expect(mocks.transactionsGet).toHaveBeenCalledTimes(22)
})

it("reports a newly saved bank's pending history and reads its backfill on a normal refresh", async () => {
    mocks.load.mockResolvedValue([first, second])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => {
        if (input.access_token === second.accessToken) throw pending
        return page(input, 1)
    })
    const response = await POST(request({ public_token: "public-token", institution: second.institution }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
        code: "bank_transactions_pending", accounts: [], transactions: [], pendingInstitutions: ["Second Bank"],
    })
    expect(mocks.link).toHaveBeenCalledExactlyOnceWith("account-a", "public-token", "Second Bank", expect.any(Headers))

    const partial = await POST(request())
    expect(partial.status).toBe(200)
    expect(await partial.json()).toMatchObject({ pendingInstitutions: ["Second Bank"], staleInstitutions: ["Second Bank"] })

    mocks.load.mockResolvedValue([second])
    const waiting = await POST(request())
    expect(waiting.status).toBe(409)
    expect(await waiting.json()).toMatchObject({ code: "bank_transactions_pending", transactions: [], accounts: [] })

    mocks.load.mockResolvedValue([first, second])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => page(input, 501))
    const ready = await POST(request())
    expect(ready.status).toBe(200)
    const result = await ready.json()
    expect(result.transactions).toContainEqual(expect.objectContaining({ accountId: "second-token-account", date: olderDate }))
    expect(result.pendingInstitutions).toBeUndefined()
    expect(mocks.link).toHaveBeenCalledOnce()
})

it("withholds incomplete histories and preserves same-name cached groups if a later page fails", async () => {
    const anotherLogin = { itemId: "third", accessToken: "third-token", institution: " first bank " }
    mocks.load.mockResolvedValue([first, second, anotherLogin])
    mocks.transactionsGet.mockImplementation(async (input: TransactionsGetRequest) => {
        if (input.access_token === first.accessToken && input.options?.offset) throw Error("private provider error")
        return page(input, 501)
    })
    const response = await POST(request())
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.staleInstitutions).toEqual(["First Bank"])
    expect(result.transactions).toHaveLength(501)
    expect(result.transactions.every((row: { accountId: string }) => row.accountId === "second-token-account")).toBe(true)
    expect(result.accounts).toEqual([expect.objectContaining({ institution: "Second Bank" })])

    mocks.load.mockResolvedValue([first, anotherLogin])
    const failed = await POST(request())
    expect(failed.status).toBe(502)
    expect(await failed.json()).toMatchObject({ transactions: [], accounts: [], staleInstitutions: ["First Bank"] })
})
