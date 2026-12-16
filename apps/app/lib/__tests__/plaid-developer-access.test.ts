import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
    auth: vi.fn(), apple: vi.fn(), stripe: vi.fn(), items: vi.fn(), save: vi.fn(),
    token: vi.fn(), exchange: vi.fn(), holdings: vi.fn(), transactions: vi.fn(), configured: vi.fn(),
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.auth }))
// The production link guard has separate cleanup tests. Keep this test offline.
vi.mock("@/lib/connection-activity", () => ({ connectionLinkGuard: async () => null }))
vi.mock("@/lib/apple-entitlement-store", () => ({ loadActiveAppleGrants: mocks.apple }))
vi.mock("@/lib/billing-entitlements", async (original) => ({
    ...await original<typeof import("../billing-entitlements")>(), loadEntitlement: mocks.stripe,
}))
vi.mock("@/lib/plaid-items", async (original) => ({
    ...await original<typeof import("../plaid-items")>(), loadItems: mocks.items, saveItem: mocks.save,
}))
vi.mock("@/lib/plaid", async (original) => ({
    ...await original<typeof import("../plaid")>(),
    isPlaidConfigured: mocks.configured,
    getPlaidClient: () => ({
        linkTokenCreate: mocks.token, itemPublicTokenExchange: mocks.exchange,
        investmentsHoldingsGet: mocks.holdings, itemRemove: async () => ({}),
        transactionsGet: mocks.transactions,
    }),
}))

import { GET as developerStatus } from "@/app/api/access/developer/route"
import { POST as create } from "@/app/api/plaid/create-link-token/route"
import { GET as connections } from "@/app/api/plaid/connections/route"
import { POST as transactions } from "@/app/api/plaid/transactions/route"
import { POST as holdings } from "@/app/api/plaid/holdings/route"
import { paidFeatureError } from "../paid-feature-access"

const owner = "a3a7b8d0-02bd-43df-94a1-c077dcb0dbea"
const other = "d0f581fc-60b4-4d5e-82ca-2617a2ab735c"
const bankEnv = "FINNACALC_DEVELOPER_BANK_USER_IDS"
const investEnv = "FINNACALC_DEVELOPER_INVESTING_USER_IDS"
const previewEnv = "FINNACALC_DEVELOPER_PREVIEW_USER_IDS"
const headers = (tier?: string) => ({
    Authorization: "Bearer fixture",
    ...(tier ? { "X-FinnaCalc-Plan-Preview": tier } : {}),
})
const get = (tier?: string) => new NextRequest("https://example.invalid", { headers: headers(tier) })
const post = (body: unknown, tier?: string) => new NextRequest("https://example.invalid", {
    method: "POST", body: JSON.stringify(body),
    headers: { ...headers(tier), "X-FinnaCalc-Developer": "true" },
})
beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv(bankEnv, owner.toUpperCase())
    vi.stubEnv(investEnv, "")
    vi.stubEnv(previewEnv, "")
    mocks.auth.mockResolvedValue(owner)
    mocks.configured.mockReturnValue(true)
    mocks.apple.mockResolvedValue([])
    mocks.stripe.mockResolvedValue(null)
    mocks.items.mockResolvedValue([])
    mocks.save.mockResolvedValue(undefined)
    mocks.token.mockResolvedValue({ data: { link_token: "fixture-link-token" } })
    mocks.exchange.mockResolvedValue({ data: { item_id: "fixture-item", access_token: "fixture-access-token" } })
    mocks.holdings.mockResolvedValue({ data: { holdings: [], securities: [], accounts: [] } })
    mocks.transactions.mockRejectedValue({ response: { data: { error_code: "PRODUCT_NOT_READY" } } })
})
afterEach(() => vi.unstubAllEnvs())

describe("developer bank access", () => {
    it("authorizes the exact verified owner for Link, transactions, holdings and connections", async () => {
        const status = await developerStatus(get())
        expect(status.headers.get("cache-control")).toBe("private, no-store")
        expect(await status.json()).toMatchObject({ bankingDeveloperAccess: true, investingDeveloperAccess: false })
        const link = await create(post({ product: "transactions", userId: other }))
        expect(link.status).toBe(200)
        expect(mocks.token.mock.calls[0][0]).toMatchObject({ user: { client_user_id: owner } })
        expect((await transactions(post({ public_token: "fixture-token", userId: other }))).status).toBe(200)
        expect(mocks.save).toHaveBeenCalledWith(owner, expect.objectContaining({ itemId: "fixture-item" }), 2, "transactions")
        expect(mocks.items.mock.calls.every(([user]) => user === owner)).toBe(true)
        expect((await holdings(post({ public_token: "fixture-token" }))).status).toBe(200)
        expect(await (await connections(get())).json()).toMatchObject({ allowance: 2, connections: [] })
        // Banking access cannot create an entitlement for a different feature.
        expect((await paidFeatureError(owner, "budgeting"))?.status).toBe(403)
    })

    it("rejects unauthenticated and unverified accounts before requesting any Plaid token", async () => {
        mocks.auth.mockResolvedValueOnce(null)
        expect((await create(post({ product: "transactions" }))).status).toBe(401)
        mocks.auth.mockResolvedValue(other)
        const denied = await create(post({ product: "transactions", userId: owner, developer: true, tier: "pro" }))
        expect(denied.status).toBe(403)
        expect(await denied.json()).toMatchObject({ code: "plaid_plan_required" })
        expect(await (await developerStatus(get())).json()).toMatchObject({ bankingDeveloperAccess: false })
        expect((await transactions(post({ public_token: "fixture-token" }))).status).toBe(403)
        expect((await holdings(post({ public_token: "fixture-token" }))).status).toBe(403)
        expect((await connections(get())).status).toBe(403)
        expect(mocks.token).not.toHaveBeenCalled()
        expect(mocks.exchange).not.toHaveBeenCalled()
        expect(mocks.items).not.toHaveBeenCalled()
    })

    it("keeps developer links under the same cap at token creation and admission", async () => {
        mocks.items.mockResolvedValue([{ itemId: "first" }, { itemId: "second" }])
        const atLimit = await create(post({ product: "transactions", allowance: 9 }))
        expect(atLimit.status).toBe(409)
        expect(await atLimit.json()).toMatchObject({ code: "bank_connection_limit_reached", allowance: 2 })
        expect((await transactions(post({ public_token: "fixture-token" }))).status).toBe(409)
        expect(mocks.token).not.toHaveBeenCalled()
        expect(mocks.exchange).not.toHaveBeenCalled()
    })

    it("preserves normal paid and free decisions and keeps outages distinct", async () => {
        vi.stubEnv(bankEnv, "*")
        expect((await create(post({ product: "transactions" }))).status).toBe(403)
        mocks.apple.mockRejectedValueOnce(new Error("Fixture subscription outage"))
        const outage = await create(post({ product: "transactions" }))
        expect(outage.status).toBe(503)
        expect(await outage.json()).not.toHaveProperty("code", "plaid_plan_required")
        mocks.apple.mockResolvedValue([{ tier: "plus" }])
        expect((await create(post({ product: "transactions" }))).status).toBe(200)
        mocks.token.mockRejectedValueOnce(new Error("Fixture provider failure"))
        expect((await create(post({ product: "transactions" }))).status).toBe(500)
    })

    it("does not turn the existing investing allowlist into a bank transactions grant", async () => {
        vi.stubEnv(bankEnv, "")
        vi.stubEnv(investEnv, owner)
        expect((await holdings(post({ public_token: "fixture-token" }))).status).toBe(200)
        expect((await create(post({ product: "transactions" }))).status).toBe(403)
        expect((await connections(get())).status).toBe(403)
    })

    it.each(["developer", "pro"])("allows another Item in the verified %s preview with one bound across all routes", async tier => {
        vi.stubEnv(bankEnv, "")
        vi.stubEnv(previewEnv, owner)
        const linked = Array.from({ length: 3 }, (_, index) => ({ itemId: String(index) }))
        mocks.items.mockResolvedValue(linked)
        mocks.items.mockResolvedValueOnce(linked.slice(0, 2))
        expect(await (await developerStatus(get())).json()).toMatchObject({ planPreviewAccess: true })
        expect((await create(post({ product: "transactions" }, tier))).status).toBe(200)
        const pending = await transactions(post({ public_token: "fixture-token" }, tier))
        expect(pending.status).toBe(409)
        expect(await pending.json()).toMatchObject({ code: "bank_transactions_pending" })
        expect(mocks.save).toHaveBeenCalledWith(owner, expect.objectContaining({ itemId: "fixture-item" }), 5, "transactions")
        const listed = await (await connections(get(tier))).json()
        expect(listed).toMatchObject({ allowance: 5, included: 5, developerPreview: true })
        expect(listed.connections.every((item: { includedInPlan: boolean }) => item.includedInPlan)).toBe(true)
        expect(mocks.apple).not.toHaveBeenCalled()
        mocks.items.mockResolvedValue(Array.from({ length: 5 }, (_, index) => ({ itemId: String(index) })))
        expect((await create(post({ product: "transactions" }, tier))).status).toBe(409)
        expect((await transactions(post({ public_token: "fixture-token" }, tier))).status).toBe(409)
        expect(mocks.exchange).toHaveBeenCalledTimes(1)
    })

    it("keeps lower preview gates, actual add-ons, verified auth, and forged headers separate", async () => {
        vi.stubEnv(previewEnv, owner)
        expect((await create(post({ product: "transactions" }, "free"))).status).toBe(403)
        expect((await create(post({ product: "transactions" }, "trader"))).status).toBe(403)
        expect(await (await connections(get("plus"))).json()).toMatchObject({ allowance: 2, developerPreview: true })
        mocks.auth.mockResolvedValue(null)
        expect((await create(post({ product: "transactions" }, "pro"))).status).toBe(401)
        mocks.auth.mockResolvedValue(other)
        expect((await create(post({ product: "transactions", userId: owner }, "pro"))).status).toBe(403)
        mocks.apple.mockResolvedValue([{ tier: "plus" }, { tier: "bank_addon", productId: "com.finnacalc.bank.extra.monthly" }])
        expect((await create(post({ product: "transactions" }, "free"))).status).toBe(200)
        expect(await (await connections(get("pro"))).json()).toMatchObject({ allowance: 3, included: 2, developerPreview: false })
    })
})
