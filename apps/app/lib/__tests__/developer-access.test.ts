vi.mock("@/lib/connection-activity", async (original) => ({...await original<typeof import("../connection-activity")>(), connectionLinkGuard: vi.fn().mockResolvedValue(null)}))
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
const OWNER = "35245322-f950-4f2a-a980-80a17bd134ab"
const OTHER = "afe2cd26-12e5-4eda-b96e-dbe0830bcecc"
const m = vi.hoisted(() => ({ user: null as string | null, apple: vi.fn(), stripe: vi.fn() }))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: async () => m.user }))
vi.mock("@/lib/apple-entitlement-store", () => ({ loadActiveAppleGrants: m.apple }))
vi.mock("@/lib/billing-entitlements", () => ({ loadEntitlement: m.stripe, entitlementIsActive: (row: any) => row?.status === "active" }))
import { developerInvestingAccess } from "../developer-access"
import { paidFeatureError } from "../paid-feature-access"
import { GET } from "../../app/api/access/developer/route"
beforeEach(() => {
    vi.resetAllMocks(); m.user = OWNER
    vi.stubEnv("FINNACALC_DEVELOPER_INVESTING_USER_IDS", OWNER)
    vi.stubEnv("FINNACALC_DEVELOPER_BANK_USER_IDS", "")
    vi.stubEnv("FINNACALC_DEVELOPER_AI_USER_IDS", "")
    vi.stubEnv("FINNACALC_DEVELOPER_PREVIEW_USER_IDS", "")
    m.apple.mockResolvedValue([]); m.stripe.mockResolvedValue(null)
})
afterEach(() => vi.unstubAllEnvs())
it("authorizes only the exact verified configured UUID without billing reads or fabricated tiers", async () => {
    expect(await paidFeatureError(OWNER, "investing")).toBeNull()
    expect(m.apple).not.toHaveBeenCalled(); expect(m.stripe).not.toHaveBeenCalled()
    const res = await GET(new NextRequest("https://test.invalid/api/access/developer"))
    expect(await res.json()).toEqual({ bankingDeveloperAccess: false, investingDeveloperAccess: true, unlimitedBrokerageConnections: false, finnaBotPersonalContextDeveloperAccess: false, planPreviewAccess: false })
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(res.headers.get("Vary")).toBe("Authorization")
})
it("leaves budgeting and ordinary free investing policy unchanged", async () => {
    expect((await paidFeatureError(OWNER, "budgeting"))?.status).toBe(403)
    expect((await paidFeatureError(OTHER, "investing"))?.status).toBe(403)
})
it("does not grant another verified user through a query parameter, body-like field or debug header", async () => {
    m.user = OTHER
    const req = new NextRequest(`https://test.invalid/api/access/developer?userId=${OWNER}&developer=true`, { headers: { "X-Developer": "true", "X-User-Id": OWNER } })
    expect(await (await GET(req)).json()).toEqual({ bankingDeveloperAccess: false, investingDeveloperAccess: false, unlimitedBrokerageConnections: false, finnaBotPersonalContextDeveloperAccess: false, planPreviewAccess: false })
})
it("reports banking access only for the verified bank allowlist owner", async () => {
    const req = new NextRequest("https://test.invalid/api/access/developer")
    vi.stubEnv("FINNACALC_DEVELOPER_BANK_USER_IDS", OTHER)
    expect(await (await GET(req)).json()).toEqual({
        bankingDeveloperAccess: false, investingDeveloperAccess: true,
        unlimitedBrokerageConnections: false, finnaBotPersonalContextDeveloperAccess: false, planPreviewAccess: false,
    })
    m.user = OTHER
    expect(await (await GET(req)).json()).toEqual({
        bankingDeveloperAccess: true, investingDeveloperAccess: false,
        unlimitedBrokerageConnections: false, finnaBotPersonalContextDeveloperAccess: false, planPreviewAccess: false,
    })
})
it("requires verified authentication even if the request claims the allowlisted UUID", async () => {
    m.user = null
    const res = await GET(new NextRequest(`https://test.invalid/api/access/developer?userId=${OWNER}`))
    expect(res.status).toBe(401); expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect((await paidFeatureError(null, "investing"))?.status).toBe(401)
})
it.each(["", "*", "@example.com", "developer", "35245322", "[\"" + OWNER + "\"]"])("defaults invalid or absent operator config to no grant: %s", config => {
    vi.stubEnv("FINNACALC_DEVELOPER_INVESTING_USER_IDS", config)
    expect(developerInvestingAccess(OWNER)).toBe(false)
})
it("accepts canonical UUID case/whitespace and rechecks configuration without cached cross-user state", async () => {
    vi.stubEnv("FINNACALC_DEVELOPER_INVESTING_USER_IDS", ` ${OWNER.toUpperCase()}, invalid `)
    expect(developerInvestingAccess(OWNER)).toBe(true)
    expect(developerInvestingAccess(OTHER)).toBe(false)
    expect(developerInvestingAccess("owner@example.com")).toBe(false)
    vi.stubEnv("FINNACALC_DEVELOPER_INVESTING_USER_IDS", "")
    expect(developerInvestingAccess(OWNER)).toBe(false)
    expect(await (await GET(new NextRequest("https://test.invalid/api/access/developer"))).json()).toEqual({ bankingDeveloperAccess: false, investingDeveloperAccess: false, unlimitedBrokerageConnections: false, finnaBotPersonalContextDeveloperAccess: false, planPreviewAccess: false })
})
it("preserves verified paid access for ordinary users", async () => {
    m.stripe.mockResolvedValue({ tier: "trader", status: "active", current_period_end: "2100-01-01T00:00:00Z" })
    expect(await paidFeatureError(OTHER, "investing")).toBeNull()
})
