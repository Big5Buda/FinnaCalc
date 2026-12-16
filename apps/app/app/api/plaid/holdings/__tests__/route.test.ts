import { beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ exchange: vi.fn(), holdings: vi.fn(), remove: vi.fn() }))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: async () => "user" }))
vi.mock("@/lib/plaid-feature-access", () => ({ plaidFeatureError: async () => null }))
vi.mock("@/lib/plaid", () => ({
    isPlaidConfigured: () => true,
    getPlaidClient: () => ({ itemPublicTokenExchange: mocks.exchange, investmentsHoldingsGet: mocks.holdings, itemRemove: mocks.remove }),
}))
import { POST } from "../route"

const request = () => new Request("https://app.example/api/plaid/holdings", { method: "POST", body: JSON.stringify({ public_token: "public" }) })
beforeEach(() => {
    vi.resetAllMocks()
    mocks.exchange.mockResolvedValue({ data: { item_id: "one-shot", access_token: "access-sandbox-one-shot" } })
    mocks.holdings.mockResolvedValue({ data: { holdings: [], securities: [], accounts: [] } })
    mocks.remove.mockResolvedValue({})
})

it("keeps the legacy response shape and removes the never-stored Item after reading", async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ holdings: [], allocation: [], accountCount: 0 })
    expect(mocks.remove).toHaveBeenCalledWith({ access_token: "access-sandbox-one-shot" })
    expect(mocks.holdings.mock.invocationCallOrder[0]).toBeLessThan(mocks.remove.mock.invocationCallOrder[0])
})
it("removes the Item even when the holdings read fails", async () => {
    mocks.holdings.mockRejectedValue(new Error("unavailable"))
    expect((await POST(request())).status).toBe(500)
    expect(mocks.remove).toHaveBeenCalledOnce()
})
