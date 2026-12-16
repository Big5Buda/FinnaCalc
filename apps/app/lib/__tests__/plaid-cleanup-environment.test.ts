import { beforeEach, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"

const mocks = vi.hoisted(() => ({ all: vi.fn(), configured: vi.fn(), remove: vi.fn() }))
vi.mock("@/lib/connection-activity", () => ({ activityAdmin: () => ({}) }))
vi.mock("@/lib/apple-entitlement-store", () => ({ loadActiveAppleGrants: vi.fn() }))
vi.mock("@/lib/billing-entitlements", () => ({ loadEntitlement: vi.fn(), entitlementIsActive: vi.fn() }))
vi.mock("@/lib/plaid-items", () => ({ loadAllItems: mocks.all }))
vi.mock("@/lib/plaid", async (original) => ({
    ...await original<typeof import("@/lib/plaid")>(),
    isPlaidConfigured: mocks.configured,
    getPlaidClient: (environment?: string) => ({ itemRemove: (args: unknown) => mocks.remove(args, environment) }),
}))
import { annualCleanupIO } from "../connection-inactivity"

const hash = (token: string) => createHash("sha256").update(token).digest("hex")
const items = [
    { itemId: "sandbox-bank", accessToken: "access-sandbox-1", institution: "A", environment: "sandbox", product: "transactions" },
    { itemId: "production-broker", accessToken: "access-production-2", institution: "B", environment: "production", product: "investments" },
    { itemId: "legacy", accessToken: "opaque", institution: "C", environment: null, product: "transactions" },
]
beforeEach(() => {
    vi.resetAllMocks()
    mocks.all.mockResolvedValue(items)
    mocks.configured.mockImplementation((environment?: string) => environment === "production")
    mocks.remove.mockResolvedValue({})
})

it("targets every product but only environments this deployment can revoke", async () => {
    const targets = await annualCleanupIO.targets("user")
    expect(targets.map((t) => t.key)).toEqual(["bank:production-broker"])
})
it("revokes with the Item's own environment and refuses one it cannot reach", async () => {
    await annualCleanupIO.removeVendor("user", { key: "bank:production-broker", kind: "bank", identity: { itemId: "production-broker", tokenHash: hash("access-production-2") } })
    expect(mocks.remove).toHaveBeenCalledWith({ access_token: "access-production-2" }, "production")
    await expect(annualCleanupIO.removeVendor("user", { key: "bank:sandbox-bank", kind: "bank", identity: { itemId: "sandbox-bank", tokenHash: hash("access-sandbox-1") } }))
        .rejects.toThrow("Bank provider unavailable")
    expect(mocks.remove).toHaveBeenCalledOnce()
})
