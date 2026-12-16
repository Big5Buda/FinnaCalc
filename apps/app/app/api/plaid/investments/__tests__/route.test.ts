import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
    user: vi.fn(), gate: vi.fn(), load: vi.fn(), link: vi.fn(), remove: vi.fn(), deleteOne: vi.fn(),
    holdings: vi.fn(), activity: vi.fn(), token: vi.fn(), guard: vi.fn(),
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.user }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: mocks.gate }))
vi.mock("@/lib/connection-activity", () => ({ connectionLinkGuard: mocks.guard }))
vi.mock("@/lib/plaid", async (original) => ({
    ...await original<typeof import("@/lib/plaid")>(),
    getPlaidClient: () => ({
        investmentsHoldingsGet: mocks.holdings, investmentsTransactionsGet: mocks.activity,
        linkTokenCreate: mocks.token, itemRemove: mocks.remove,
    }),
}))
vi.mock("@/lib/plaid-items", async (original) => ({
    ...await original<typeof import("@/lib/plaid-items")>(), loadItems: mocks.load, deleteItem: mocks.deleteOne,
}))
vi.mock("@/lib/plaid-bank-link", () => ({ linkInvestmentsForUser: mocks.link }))
import { GET, POST } from "../route"
import { POST as linkToken } from "../link-token/route"
import { POST as link } from "../link/route"
import { POST as disconnect } from "../disconnect/route"
import { InvestmentConnectionLimitError } from "@/lib/plaid-items"

const broker = { itemId: "broker", accessToken: "access-sandbox-b", institution: "Broker", linkedAt: "2026-12-01T00:00:00Z" }
const req = (body?: unknown, method = "POST") => new Request("https://app.example/api/plaid/investments", {
    method, body: body === undefined ? undefined : JSON.stringify(body),
})
const pending = { response: { data: { error_code: "PRODUCT_NOT_READY", error_type: "ITEM_ERROR" } } }

beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv("PLAID_INVESTMENTS_ENABLED", "true")
    vi.stubEnv("PLAID_ENV", "sandbox")
    vi.stubEnv("PLAID_CLIENT_ID", "client")
    vi.stubEnv("PLAID_SECRET", "secret")
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", "")
    mocks.user.mockResolvedValue("user")
    mocks.gate.mockResolvedValue(null)
    mocks.guard.mockResolvedValue(null)
    mocks.load.mockResolvedValue([broker])
    mocks.remove.mockResolvedValue({})
    mocks.deleteOne.mockResolvedValue(undefined)
    mocks.token.mockResolvedValue({ data: { link_token: "link-fixture" } })
    mocks.holdings.mockResolvedValue({ data: {
        accounts: [{ account_id: "a", name: "Brokerage", mask: null, type: "investment", subtype: "brokerage", balances: { current: 100, available: null, iso_currency_code: "USD", unofficial_currency_code: null } }],
        holdings: [{ account_id: "a", security_id: "s", institution_price: 10, institution_value: 100, cost_basis: null, quantity: 10, iso_currency_code: "USD", unofficial_currency_code: null }],
        securities: [{ security_id: "s", name: "Fund", ticker_symbol: "FND", type: "etf", close_price: 10, close_price_as_of: null, iso_currency_code: "USD", unofficial_currency_code: null, is_cash_equivalent: false }],
    } })
    mocks.activity.mockRejectedValue(pending)
})
afterEach(() => vi.unstubAllEnvs())

it("is off unless explicitly enabled", async () => {
    vi.stubEnv("PLAID_INVESTMENTS_ENABLED", "1")
    for (const response of [await POST(req()), await linkToken(req()), await link(req({ public_token: "p" }))]) {
        expect(response.status).toBe(404)
        expect(await response.json()).toMatchObject({ code: "plaid_feature_disabled" })
    }
    expect(mocks.load).not.toHaveBeenCalled()
})
it("lists only Investments Items, with no Plaid call", async () => {
    const response = await GET(req(undefined, "GET"))
    expect(mocks.gate).toHaveBeenCalledWith("user", "investing", expect.anything())
    expect(mocks.load).toHaveBeenCalledWith("user", "investments")
    expect(await response.json()).toEqual({
        environment: "sandbox", linkAvailable: true,
        connections: [{ itemId: "broker", institution: "Broker", linkedAt: "2026-12-01T00:00:00Z" }],
        allowance: 2, connected: 1,
    })
    expect(mocks.holdings).not.toHaveBeenCalled()
})
it("keeps the management listing reachable after the plan lapses or the flag is off", async () => {
    mocks.gate.mockResolvedValue(Response.json({ code: "plaid_plan_required" }, { status: 403 }))
    let body = await (await GET(req(undefined, "GET"))).json()
    expect(body).toMatchObject({ linkAvailable: false, connected: 1 })
    vi.stubEnv("PLAID_INVESTMENTS_ENABLED", "")
    mocks.gate.mockResolvedValue(null)
    body = await (await GET(req(undefined, "GET"))).json()
    expect(body).toMatchObject({ linkAvailable: false, connected: 1 })
    mocks.user.mockResolvedValue(null)
    expect((await GET(req(undefined, "GET"))).status).toBe(401)
})
it("requires the Investing plan to read holdings", async () => {
    mocks.gate.mockResolvedValue(Response.json({ code: "plaid_plan_required" }, { status: 403 }))
    expect((await POST(req({}))).status).toBe(403)
    expect(mocks.holdings).not.toHaveBeenCalled()
})
it("reports initializing activity as pending beside ready holdings", async () => {
    const response = await POST(req({}))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.partial).toBe(true)
    expect(body.items[0]).toMatchObject({
        itemId: "broker", holdingsStatus: "ok", activityStatus: "pending", activityCode: "PRODUCT_NOT_READY",
        transactions: [], totalTransactions: null,
    })
    expect(body.items[0].holdings[0]).toMatchObject({ costBasis: null, currency: "USD" })
    expect(mocks.activity.mock.calls[0][0]).toMatchObject({ access_token: "access-sandbox-b", options: { offset: 0, count: 500 } })
})
it("rejects an invalid window before calling Plaid", async () => {
    const response = await POST(req({ startDate: "2020-01-01", endDate: "2026-01-01" }))
    expect(response.status).toBe(400)
    expect((await POST(req({ itemID: "broker" }))).status).toBe(400)
    expect(mocks.holdings).not.toHaveBeenCalled()
})
it("answers 502 only when every read failed", async () => {
    mocks.holdings.mockRejectedValue({ response: { data: { error_code: "ITEM_LOGIN_REQUIRED" } } })
    mocks.activity.mockRejectedValue({ response: { data: { error_code: "ITEM_LOGIN_REQUIRED" } } })
    expect((await POST(req({}))).status).toBe(502)
})
it("refuses a Link token past the separate investments allowance", async () => {
    mocks.load.mockResolvedValue([broker, { ...broker, itemId: "second" }])
    const response = await linkToken(req({}))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "investment_connection_limit_reached", allowance: 2, connected: 2 })
    expect(mocks.token).not.toHaveBeenCalled()
})
it("creates an Investments-only Link token with the iOS universal link when configured", async () => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", "https://app.finnacalc.com/plaid/ios-oauth")
    mocks.load.mockResolvedValue([])
    expect((await linkToken(req({ platform: "ios" }))).status).toBe(200)
    expect(mocks.token.mock.calls[0][0]).toMatchObject({ products: ["investments"], redirect_uri: "https://app.finnacalc.com/plaid/ios-oauth", user: { client_user_id: "user" } })
    await linkToken(req({}))
    expect(mocks.token.mock.calls[1][0].redirect_uri).toBeUndefined()
    expect(mocks.token.mock.calls[1][0].access_token).toBeUndefined()
})
it("creates an update-mode token for the caller's own Item without the add cap or products", async () => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", "https://app.finnacalc.com/plaid/ios-oauth")
    mocks.load.mockResolvedValue([broker, { ...broker, itemId: "second", accessToken: "access-sandbox-2" }])
    const response = await linkToken(req({ itemId: "second", platform: "ios" }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ link_token: "link-fixture", mode: "update" })
    const args = mocks.token.mock.calls[0][0]
    expect(args).toMatchObject({ access_token: "access-sandbox-2", redirect_uri: "https://app.finnacalc.com/plaid/ios-oauth", user: { client_user_id: "user" } })
    expect(args.products).toBeUndefined()
    expect(mocks.load).toHaveBeenCalledWith("user", "investments")
})
it("refuses update mode for an Item the caller does not hold as Investments", async () => {
    const response = await linkToken(req({ itemId: "someone-elses-or-a-bank" }))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: "plaid_item_not_found" })
    expect((await linkToken(req({ itemId: 42 }))).status).toBe(400)
    expect(mocks.token).not.toHaveBeenCalled()
})
it("maps the atomic admission limit on link", async () => {
    mocks.link.mockRejectedValue(new InvestmentConnectionLimitError(2))
    const response = await link(req({ public_token: "public" }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "investment_connection_limit_reached" })
})
it("stops at the cleanup guard before exchanging a token", async () => {
    mocks.guard.mockResolvedValue(Response.json({ code: "connection_cleanup_in_progress" }, { status: 409 }))
    expect((await link(req({ public_token: "public" }))).status).toBe(409)
    expect(mocks.link).not.toHaveBeenCalled()
})
it("disconnects only Investments Items, vendor first, even with the surface switched off", async () => {
    vi.stubEnv("PLAID_INVESTMENTS_ENABLED", "")
    const response = await disconnect(req({}))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ removed: 1, remaining: 0 })
    expect(mocks.load).toHaveBeenCalledWith("user", "investments")
    expect(mocks.remove.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteOne.mock.invocationCallOrder[0])
})
it.each([
    ["an empty body", undefined], ["malformed JSON", "{"], ["an array", "[]"], ["an empty itemId", JSON.stringify({ itemId: "" })],
    ["a blank itemId", JSON.stringify({ itemId: "  " })], ["a numeric itemId", JSON.stringify({ itemId: 7 })], ["a null itemId", JSON.stringify({ itemId: null })],
    ["a mistyped selector", JSON.stringify({ itemID: "broker" })], ["an extra key", JSON.stringify({ itemId: "broker", all: true })],
])("refuses %s before removing anything", async (_label, raw) => {
    const response = await disconnect(new Request("https://app.example/api/plaid/investments/disconnect", { method: "POST", body: raw }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: "invalid_request" })
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
})
it("removes only the named Item", async () => {
    mocks.load.mockResolvedValue([broker, { ...broker, itemId: "second", accessToken: "access-sandbox-2" }])
    expect(await (await disconnect(req({ itemId: "second" }))).json()).toEqual({ removed: 1, remaining: 1 })
    expect(mocks.remove).toHaveBeenCalledWith({ access_token: "access-sandbox-2" })
})
it("retains the credential when Plaid cannot remove the Item", async () => {
    mocks.remove.mockRejectedValue(new Error("unavailable"))
    expect((await disconnect(req({}))).status).toBe(502)
    expect(mocks.deleteOne).not.toHaveBeenCalled()
})
