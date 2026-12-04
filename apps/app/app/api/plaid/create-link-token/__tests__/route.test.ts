import { readFileSync } from "node:fs"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Products } from "plaid"

const mocks = vi.hoisted(() => ({
    create: vi.fn(), gate: vi.fn(), load: vi.fn(), allowance: vi.fn(), user: vi.fn(),
}))
vi.mock("@/lib/plaid", () => ({ isPlaidConfigured: () => true, getPlaidClient: () => ({ linkTokenCreate: mocks.create }) }))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.user }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: mocks.gate }))
vi.mock("@/lib/connection-activity", () => ({ connectionLinkGuard: async () => null }))
vi.mock("@/lib/bank-allowance", () => ({ bankConnectionAllowance: mocks.allowance }))
vi.mock("@/lib/plaid-items", () => ({ loadItems: mocks.load, BankConnectionLimitError: Error }))
import { GET as oauthFallback } from "@/app/plaid/ios-oauth/route"
import { POST } from "../route"

const redirectURI = "https://app.finnacalc.com/plaid/ios-oauth"

beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", undefined)
    mocks.user.mockResolvedValue("account-a")
    mocks.create.mockResolvedValue({ data: { link_token: "link-token" } })
    mocks.gate.mockResolvedValue(null)
    mocks.load.mockResolvedValue([])
    mocks.allowance.mockResolvedValue(2)
})

it.each([
    { input: "transactions", product: Products.Transactions, feature: "budgeting", days: 730 },
    { input: "liabilities", product: Products.Liabilities, feature: "budgeting", days: undefined },
    { input: "investments", product: Products.Investments, feature: "investing", days: undefined },
    { input: undefined, product: Products.Investments, feature: "investing", days: undefined },
])("limits initial history settings to Transactions Link (product $input)", async ({ input, product, feature, days }) => {
    const response = await POST(new Request("https://app.example/api/plaid/create-link-token", {
        method: "POST", body: input ? JSON.stringify({ product: input }) : undefined,
    }))
    expect(await response.json()).toEqual({ link_token: "link-token" })
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
        user: { client_user_id: "account-a" },
        client_name: "FinnaCalc",
        products: [product],
        country_codes: ["US"],
        language: "en",
        ...(days ? { transactions: { days_requested: days } } : {}),
    })
    expect(mocks.gate).toHaveBeenCalledWith("account-a", feature, expect.any(Headers))
})

afterEach(() => vi.unstubAllEnvs())

function request(body: { product: string; platform?: string; redirect_uri?: string }) {
    return new Request("https://app.example/api/plaid/create-link-token", {
        method: "POST", body: JSON.stringify(body),
    })
}

it("adds only the configured return URI to an opted-in iOS Transactions token", async () => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", redirectURI)
    const response = await POST(request({ product: "transactions", platform: "ios", redirect_uri: "https://elsewhere.example" }))
    expect(response.status).toBe(200)
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        redirect_uri: redirectURI, transactions: { days_requested: 730 },
    }))
})

it.each([
    { body: { product: "transactions" }, env: redirectURI },
    { body: { product: "transactions", platform: "web" }, env: redirectURI },
    { body: { product: "investments", platform: "ios" }, env: redirectURI },
    { body: { product: "transactions", platform: "ios" }, env: undefined },
])("leaves other clients and the default deployment unchanged ($body, $env)", async ({ body, env }) => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", env)
    const response = await POST(request(body))
    expect(response.status).toBe(200)
    expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("redirect_uri")
})

it("rejects an unassociated return URL before calling Plaid", async () => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", redirectURI + "?unexpected=1")
    const response = await POST(request({ product: "transactions", platform: "ios" }))
    expect(response.status).toBe(503)
    expect(mocks.create).not.toHaveBeenCalled()
})

it("keeps verified identity, plan and bank allowance checks on the opted-in route", async () => {
    vi.stubEnv("PLAID_IOS_REDIRECT_URI", redirectURI)
    const body = { product: "transactions", platform: "ios" }
    mocks.user.mockResolvedValueOnce(null)
    mocks.gate.mockResolvedValueOnce(new Response(null, { status: 401 }))
    expect((await POST(request(body))).status).toBe(401)
    expect(mocks.gate).toHaveBeenLastCalledWith(null, "budgeting", expect.any(Headers))
    mocks.gate.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await POST(request(body))).status).toBe(403)
    mocks.load.mockResolvedValueOnce([{}, {}])
    const response = await POST(request(body))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "bank_connection_limit_reached" })
    expect(mocks.create).not.toHaveBeenCalled()
})

it("associates exactly the iOS return path and serves a private-by-default browser fallback", async () => {
    const config = JSON.parse(readFileSync(new URL("../../../../../public/.well-known/apple-app-site-association", import.meta.url), "utf-8"))
    expect(config.applinks.details).toEqual([{
        appIDs: ["73ZXCGB2HV.com.finnacalc.FinnaCalcIOS"],
        components: [{ "/": new URL(redirectURI).pathname }],
    }])
    const response = oauthFallback()
    expect(response.status).toBe(200)
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(await response.text()).toContain("Open FinnaCalc on your iPhone")
})
