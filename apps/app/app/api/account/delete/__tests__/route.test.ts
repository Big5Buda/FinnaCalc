import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
    getUser: vi.fn(), deleteUser: vi.fn(), revoke: vi.fn(), items: vi.fn(), transcripts: vi.fn(),
    loadItems: vi.fn(), itemRemove: vi.fn(), plaidConfigured: vi.fn(), deleted: new Set<string>(),
    legacyLinks: vi.fn(),
}))
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({
    from: () => ({ select: () => ({ eq: (field: string, owner: string) => ({ limit: () => mocks.legacyLinks(field, owner) }) }) }),
    auth: { getUser: mocks.getUser, admin: { deleteUser: mocks.deleteUser } },
}) }))
// loadItems feeds the store snapshot; rows default to Sandbox like the
// migration backfill, and a row deleted by `items` (deleteItem) is gone.
vi.mock("@/lib/plaid-items", () => ({
    deleteItem: async (user: string, itemId: string) => { await mocks.items(user, itemId); mocks.deleted.add(itemId) },
    loadAllItems: async (user: string) => ((await mocks.loadItems(user)) as { itemId: string }[])
        .filter((item) => !mocks.deleted.has(item.itemId)).map((item) => ({ environment: "sandbox", ...item })),
}))
vi.mock("@/lib/plaid", async (original) => ({
    ...await original<typeof import("@/lib/plaid")>(),
    getPlaidClient: (environment?: string) => ({ itemRemove: (args: unknown) => mocks.itemRemove(args, environment) }),
    isPlaidConfigured: mocks.plaidConfigured,
}))
vi.mock("@/lib/ai-transcript", () => ({ deleteAllTranscripts: mocks.transcripts }))
vi.mock("@/lib/apple-revocation", async (original) => ({
    ...await original<typeof import("@/lib/apple-revocation")>(), revokeAppleAuthorization: mocks.revoke,
}))
import { POST } from "../route"
import { AppleIdentityMismatchError } from "@/lib/apple-revocation"

function request(body: unknown = {}, authenticated = true) {
    return new NextRequest("https://app.finnacalc.com/api/account/delete", {
        method: "POST", headers: {
            "Content-Type": "application/json", ...(authenticated ? { Authorization: "Bearer verified-session" } : {}),
        }, body: JSON.stringify(body),
    })
}

beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co")
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "server-test-key")
    mocks.getUser.mockResolvedValue({ data: { user: {
        id: "account-being-deleted", identities: [{ provider: "apple", id: "linked-subject", identity_data: { sub: "linked-subject" } }],
    } }, error: null })
    mocks.deleteUser.mockResolvedValue({ error: null })
    mocks.revoke.mockResolvedValue(undefined)
    mocks.items.mockResolvedValue(undefined)
    mocks.deleted.clear()
    mocks.loadItems.mockResolvedValue([])
    mocks.itemRemove.mockResolvedValue({})
    mocks.plaidConfigured.mockReturnValue(true)
    mocks.transcripts.mockResolvedValue(undefined)
    mocks.legacyLinks.mockResolvedValue({data: [], error: null})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("account deletion", () => {
    it("rejects unsigned requests before deleting any data", async () => {
        expect((await POST(request({}, false))).status).toBe(401)
        expect(mocks.deleteUser).not.toHaveBeenCalled()
        expect(mocks.items).not.toHaveBeenCalled()
    })
    it("revokes the caller's verified Apple identity before deleting their account", async () => {
        const response = await POST(request({ appleAuthorizationCode: "fresh-code" }))
        expect(await response.json()).toEqual({ deleted: true, appleRevocation: "revoked" })
        expect(mocks.revoke).toHaveBeenCalledWith("fresh-code", ["linked-subject"])
        expect(mocks.deleteUser).toHaveBeenCalledWith("account-being-deleted")
        expect(mocks.revoke.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteUser.mock.invocationCallOrder[0])
    })
    it("rejects another Apple account without deleting either account's data", async () => {
        mocks.revoke.mockRejectedValue(new AppleIdentityMismatchError())
        expect((await POST(request({ appleAuthorizationCode: "other-account-code" }))).status).toBe(403)
        expect(mocks.items).not.toHaveBeenCalled()
        expect(mocks.deleteUser).not.toHaveBeenCalled()
    })
    it("fulfills deletion without an Apple token and reports manual revocation", async () => {
        const response = await POST(request())
        expect(await response.json()).toEqual({ deleted: true, appleRevocation: "manual_required" })
        expect(mocks.revoke).not.toHaveBeenCalled()
    })
    it("treats a null JSON body as a deletion without an Apple token", async () => {
        const response = await POST(request(null))
        expect(await response.json()).toEqual({ deleted: true, appleRevocation: "manual_required" })
    })
    it("fulfills deletion when Apple is unavailable without claiming revocation", async () => {
        mocks.revoke.mockRejectedValue(new Error("Apple unavailable"))
        const response = await POST(request({ appleAuthorizationCode: "fresh-code" }))
        expect(await response.json()).toEqual({ deleted: true, appleRevocation: "manual_required" })
        expect(mocks.deleteUser).toHaveBeenCalledOnce()
    })
    it("does not request Apple authorization for an email-only account", async () => {
        mocks.getUser.mockResolvedValue({ data: { user: { id: "email-user", identities: [{ provider: "email" }] } }, error: null })
        const response = await POST(request())
        expect(await response.json()).toEqual({ deleted: true, appleRevocation: "not_required" })
        expect(mocks.revoke).not.toHaveBeenCalled()
    })
    it("never returns success when account removal fails", async () => {
        mocks.deleteUser.mockResolvedValue({ error: { message: "Database unavailable" } })
        const response = await POST(request())
        expect(response.status).toBe(500)
        expect(await response.json()).not.toHaveProperty("deleted", true)
    })
    it.each([{data: [{user_id: "account-being-deleted"}], error: null}, {data: null, error: {code: "unavailable"}}])(
        "protects legacy connections before revoking Apple or Plaid access", async result => {
            mocks.legacyLinks.mockResolvedValue(result)
            expect((await POST(request({ appleAuthorizationCode: "code" }))).status).toBe(503)
            expect(mocks.legacyLinks).toHaveBeenCalledWith("user_id", "account-being-deleted")
            expect(mocks.revoke).not.toHaveBeenCalled()
            expect(mocks.loadItems).not.toHaveBeenCalled()
            expect(mocks.deleteUser).not.toHaveBeenCalled()
        })
    it("removes live Plaid Items before discarding access tokens or deleting the account", async () => {
        mocks.loadItems.mockResolvedValue([{ itemId: "bank", accessToken: "bank-token" }])
        expect((await POST(request())).status).toBe(200)
        expect(mocks.itemRemove).toHaveBeenCalledWith({ access_token: "bank-token" }, "sandbox")
        expect(mocks.items).toHaveBeenCalledWith("account-being-deleted", "bank")
        expect(mocks.itemRemove.mock.invocationCallOrder[0]).toBeLessThan(mocks.items.mock.invocationCallOrder[0])
        expect(mocks.items.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteUser.mock.invocationCallOrder[0])
    })
    it("retains bank credentials and account when Plaid removal fails, so deletion can be retried", async () => {
        mocks.loadItems.mockResolvedValue([{ itemId: "bank", accessToken: "bank-token" }])
        mocks.itemRemove.mockRejectedValue(new Error("Plaid unavailable"))
        expect((await POST(request())).status).toBe(502)
        expect(mocks.items).not.toHaveBeenCalled()
        expect(mocks.deleteUser).not.toHaveBeenCalled()
    })
    it.each(["ITEM_NOT_FOUND", "INVALID_ACCESS_TOKEN"])("accepts Plaid's already-removed %s during a retry", async (code) => {
        mocks.loadItems.mockResolvedValue([{ itemId: "bank", accessToken: "old-bank-token" }])
        mocks.itemRemove.mockRejectedValue({ response: { data: { error_code: code } } })
        expect((await POST(request())).status).toBe(200)
        expect(mocks.deleteUser).toHaveBeenCalledOnce()
    })
    it("revokes each Item with its own environment's client and retains the account when one is unreachable", async () => {
        mocks.loadItems.mockResolvedValue([
            { itemId: "sandbox-bank", accessToken: "access-sandbox-1", environment: "sandbox" },
            { itemId: "production-brokerage", accessToken: "access-production-2", environment: "production", product: "investments" },
        ])
        mocks.plaidConfigured.mockImplementation((environment?: string) => environment !== "production")
        expect((await POST(request())).status).toBe(503)
        expect(mocks.itemRemove).not.toHaveBeenCalled()
        expect(mocks.items).not.toHaveBeenCalled()
        expect(mocks.deleteUser).not.toHaveBeenCalled()

        mocks.plaidConfigured.mockReturnValue(true)
        expect((await POST(request())).status).toBe(200)
        expect(mocks.itemRemove.mock.calls).toEqual([
            [{ access_token: "access-sandbox-1" }, "sandbox"], [{ access_token: "access-production-2" }, "production"],
        ])
    })
    it("retains the account when a legacy Item's environment is unknown", async () => {
        mocks.loadItems.mockResolvedValue([{ itemId: "legacy", accessToken: "opaque", environment: null }])
        expect((await POST(request())).status).toBe(503)
        expect(mocks.itemRemove).not.toHaveBeenCalled()
        expect(mocks.deleteUser).not.toHaveBeenCalled()
    })
    it("retains the account when an Item is linked after the removal snapshot", async () => {
        let reads = 0
        mocks.loadItems.mockImplementation(async () => (++reads === 1
            ? [{ itemId: "bank", accessToken: "access-sandbox-1" }]
            : [{ itemId: "bank", accessToken: "access-sandbox-1" }, { itemId: "late", accessToken: "access-sandbox-2" }]))
        expect((await POST(request())).status).toBe(409)
        expect(mocks.items).toHaveBeenCalledOnce()
        expect(mocks.itemRemove).toHaveBeenCalledOnce()
        expect(mocks.deleteUser).not.toHaveBeenCalled()
    })
})
