import { beforeEach, expect, it, vi } from "vitest"
import { Products } from "plaid"

const mocks = vi.hoisted(() => ({
    create: vi.fn(), gate: vi.fn(), load: vi.fn(), allowance: vi.fn(),
}))
vi.mock("@/lib/plaid", () => ({ isPlaidConfigured: () => true, getPlaidClient: () => ({ linkTokenCreate: mocks.create }) }))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: async () => "account-a" }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: mocks.gate }))
vi.mock("@/lib/connection-activity", () => ({ connectionLinkGuard: async () => null }))
vi.mock("@/lib/bank-allowance", () => ({ bankConnectionAllowance: mocks.allowance }))
vi.mock("@/lib/plaid-items", () => ({ loadItems: mocks.load }))
import { POST } from "../route"

beforeEach(() => {
    vi.resetAllMocks()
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
