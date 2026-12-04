import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ apple: vi.fn(), stripe: vi.fn() }))
vi.mock("../apple-entitlement-store", () => ({ loadActiveAppleGrants: mocks.apple }))
vi.mock("../billing-entitlements", () => ({ loadEntitlement: mocks.stripe, entitlementIsActive: (row: any) => row != null && ["active", "trialing"].includes(row.status) }))
import { paidFeatureError } from "../paid-feature-access"
beforeEach(() => {
    vi.resetAllMocks()
    mocks.apple.mockResolvedValue([])
    mocks.stripe.mockResolvedValue(null)
})
afterEach(() => vi.unstubAllEnvs())
it("requires identity before reading or granting a paid entitlement", async () => {
    expect((await paidFeatureError(null, "budgeting"))?.status).toBe(401)
    expect(mocks.apple).not.toHaveBeenCalled()
    expect(mocks.stripe).not.toHaveBeenCalled()
})
it("no persisted paid plan means no access", async () => {
    expect((await paidFeatureError("user", "budgeting"))?.status).toBe(403)
})
it("verifies exact feature scope from Apple grants", async () => {
    mocks.apple.mockResolvedValue([{ tier: "trader" }])
    expect(await paidFeatureError("user", "investing")).toBeNull()
    expect((await paidFeatureError("user", "budgeting"))?.status).toBe(403)
    mocks.apple.mockResolvedValue([{ tier: "pro" }])
    expect(await paidFeatureError("user", "budgeting")).toBeNull()
})
it("keeps verified active Stripe subscriptions working if Apple storage is unavailable", async () => {
    mocks.apple.mockRejectedValue(new Error("missing Apple table"))
    mocks.stripe.mockResolvedValue({ tier: "plus", status: "active", current_period_end: new Date(Date.now() + 60_000).toISOString() })
    expect(await paidFeatureError("user", "budgeting")).toBeNull()
})
it("expired Stripe access cannot grant paid APIs", async () => {
    mocks.stripe.mockResolvedValue({ tier: "pro", status: "active", current_period_end: "2000-01-01T00:00:00Z" })
    expect((await paidFeatureError("user", "budgeting"))?.status).toBe(403)
})
it("unavailable entitlement verification fails closed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.apple.mockRejectedValue(Object.assign(new Error("SECRET-DO-NOT-LOG"), { storeCode: "PGRST205" }))
    const response = await paidFeatureError("user", "budgeting")
    expect(response?.status).toBe(503)
    const body = await response!.json()
    expect(body.code).toBe("entitlement_unavailable")
    expect(body.requestId).toMatch(/^[a-f0-9-]{36}$/)
    expect(warn).toHaveBeenCalledWith("[entitlement_unavailable]", { requestId: body.requestId,
        failures: [{ stage: "apple_entitlements", code: "PGRST205" }] })
    expect(JSON.stringify([warn.mock.calls, body])).not.toContain("SECRET-DO-NOT-LOG")
    warn.mockRestore()
})

it.each([
    ["free", 403, 403], ["plus", null, 403], ["trader", 403, null],
    ["developer", null, null], ["pro", null, null],
] as const)("uses the verified %s preview for budgeting and investing", async (tier, budget, investing) => {
    const owner = "11111111-1111-4111-8111-111111111111"
    vi.stubEnv("FINNACALC_DEVELOPER_PREVIEW_USER_IDS", owner)
    vi.stubEnv("FINNACALC_DEVELOPER_INVESTING_USER_IDS", owner)
    mocks.apple.mockResolvedValue([{ tier: "pro" }])
    const headers = new Headers({ "X-FinnaCalc-Plan-Preview": tier })
    expect((await paidFeatureError(owner, "budgeting", headers))?.status ?? null).toBe(budget)
    expect((await paidFeatureError(owner, "investing", headers))?.status ?? null).toBe(investing)
    expect(mocks.apple).not.toHaveBeenCalled()
    expect(await paidFeatureError(owner, "budgeting")).toBeNull()
    expect((await paidFeatureError(null, "budgeting", headers))?.status).toBe(401)
})
