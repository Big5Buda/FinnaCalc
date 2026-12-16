import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ user: vi.fn(), gate: vi.fn(), load: vi.fn(), claim: vi.fn(), balance: vi.fn() }))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.user }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: mocks.gate }))
vi.mock("@/lib/plaid", async (original) => ({
    ...await original<typeof import("@/lib/plaid")>(),
    getPlaidClient: () => ({ accountsBalanceGet: mocks.balance }),
}))
vi.mock("@/lib/plaid-items", async (original) => ({
    ...await original<typeof import("@/lib/plaid-items")>(), loadItems: mocks.load, claimBalanceRefresh: mocks.claim,
}))
import { POST } from "../route"

const first = { itemId: "first", accessToken: "access-sandbox-1", institution: "First Bank", environment: "sandbox" }
const second = { itemId: "second", accessToken: "access-sandbox-2", institution: null, environment: "sandbox" }
const request = (body?: unknown) => new Request("https://app.example/api/plaid/balance", {
    method: "POST", body: body === undefined ? undefined : JSON.stringify(body),
})
const account = (balances: Record<string, unknown>) => ({
    account_id: "acct", name: "Checking", official_name: null, mask: "0000", type: "depository", subtype: "checking", balances,
})

beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv("PLAID_REALTIME_BALANCE_ENABLED", "true")
    vi.stubEnv("PLAID_ENV", "sandbox")
    vi.stubEnv("PLAID_CLIENT_ID", "client")
    vi.stubEnv("PLAID_SECRET", "secret")
    mocks.user.mockResolvedValue("user")
    mocks.gate.mockResolvedValue(null)
    mocks.load.mockResolvedValue([first])
    mocks.claim.mockImplementation(async (_user: string, ids: string[]) => new Set(ids))
    mocks.balance.mockResolvedValue({ data: { accounts: [account({ current: 10.5, available: null, limit: null, iso_currency_code: null, unofficial_currency_code: null })] } })
})
afterEach(() => vi.unstubAllEnvs())

it("is off, and calls nothing billable, unless explicitly enabled", async () => {
    vi.stubEnv("PLAID_REALTIME_BALANCE_ENABLED", "")
    const response = await POST(request())
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: "plaid_feature_disabled" })
    expect(mocks.balance).not.toHaveBeenCalled()
})
it("fails closed on an invalid Plaid environment", async () => {
    vi.stubEnv("PLAID_ENV", "prod")
    const response = await POST(request())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "plaid_unavailable" })
})
it("requires the Budgeting plan", async () => {
    mocks.gate.mockResolvedValue(Response.json({ code: "plaid_plan_required" }, { status: 403 }))
    expect((await POST(request())).status).toBe(403)
    expect(mocks.gate).toHaveBeenCalledWith("user", "budgeting", expect.anything())
    expect(mocks.balance).not.toHaveBeenCalled()
})
it("keeps missing values null instead of inventing zero or USD", async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    const body = await response.json()
    expect(body).toMatchObject({ environment: "sandbox", partial: false })
    expect(body.accounts[0]).toEqual({
        itemId: "first", institution: "First Bank", accountId: "acct", name: "Checking", mask: "0000",
        type: "depository", subtype: "checking", current: 10.5, available: null, limit: null,
        currency: null, unofficialCurrency: null, lastUpdatedAt: null,
    })
    expect(body.items).toEqual([{ itemId: "first", institution: "First Bank", status: "ok", accountCount: 1 }])
})
it("scopes to one owned Item and its accounts", async () => {
    mocks.load.mockResolvedValue([first, second])
    await POST(request({ itemId: "second", accountIds: ["acct", "acct"] }))
    expect(mocks.balance).toHaveBeenCalledOnce()
    expect(mocks.balance.mock.calls[0][0]).toEqual({ access_token: "access-sandbox-2", options: { account_ids: ["acct"] } })
})
it("refuses an Item the caller does not own and account ids without an Item", async () => {
    expect((await POST(request({ itemId: "someone-else" }))).status).toBe(404)
    const invalid = await POST(request({ accountIds: ["acct"] }))
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: "invalid_request" })
    expect(mocks.balance).not.toHaveBeenCalled()
})
it("refuses a mistyped selector instead of reading every Item", async () => {
    mocks.load.mockResolvedValue([first, second])
    expect((await POST(request({ itemID: "first" }))).status).toBe(400)
    expect(mocks.balance).not.toHaveBeenCalled()
    expect(mocks.claim).not.toHaveBeenCalled()
})
it("reports partial failures per Item with Plaid's code", async () => {
    mocks.load.mockResolvedValue([first, second])
    mocks.balance.mockImplementation(async ({ access_token }: { access_token: string }) => {
        if (access_token === second.accessToken) throw { response: { data: { error_code: "ITEM_LOGIN_REQUIRED", error_type: "ITEM_ERROR" } } }
        return { data: { accounts: [account({ current: 1, available: 1, limit: null, iso_currency_code: "USD", unofficial_currency_code: null, last_updated_datetime: "2026-12-15T10:00:00Z" })] } }
    })
    const body = await (await POST(request())).json()
    expect(body.partial).toBe(true)
    expect(body.accounts).toHaveLength(1)
    expect(body.accounts[0].lastUpdatedAt).toBe("2026-12-15T10:00:00Z")
    expect(body.items[1]).toEqual({ itemId: "second", institution: null, status: "login_required", code: "ITEM_LOGIN_REQUIRED", accountCount: 0 })
})
it("answers 502 when every Item fails, and maps the balance rate limit", async () => {
    mocks.balance.mockRejectedValue({ response: { data: { error_code: "BALANCE_LIMIT", error_type: "RATE_LIMIT_EXCEEDED" } } })
    const response = await POST(request())
    expect(response.status).toBe(502)
    expect((await response.json()).items[0]).toMatchObject({ status: "rate_limited", code: "BALANCE_LIMIT" })
})
it("does not bill an Item still inside its cooldown", async () => {
    mocks.claim.mockResolvedValue(new Set())
    const response = await POST(request())
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({ code: "plaid_balance_cooldown", retryAfterSeconds: 300 })
    expect(mocks.balance).not.toHaveBeenCalled()
})
it("claims the cooldown before the vendor call", async () => {
    await POST(request())
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.balance.mock.invocationCallOrder[0])
    expect(mocks.claim).toHaveBeenCalledWith("user", ["first"], 300)
})
