import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ getUser: vi.fn(), getClaims: vi.fn(), tokens: [] as string[] }))
vi.mock("@supabase/supabase-js", () => ({
    createClient: () => ({
        auth: {
            getUser: (token: string) => { m.tokens.push(`user:${token}`); return m.getUser(token) },
            getClaims: (token: string) => { m.tokens.push(`claims:${token}`); return m.getClaims(token) },
        },
    }),
}))
import { verifiedAppUser, verifiedAppUserId } from "../supabase-auth"

const USER = "11111111-1111-1111-1111-111111111111"
const admitted = { sub: USER, role: "authenticated", aal: "aal2", session_id: "s1", amr: [{ method: "password", timestamp: 1 }, { method: "totp", timestamp: 2 }] }

function request(headers: Record<string, string> = { Authorization: "Bearer the-token" }, url = "https://app.finnacalc.com/api/x") {
    return new Request(url, { headers })
}

beforeEach(() => {
    vi.clearAllMocks()
    m.tokens = []
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon")
    m.getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
    m.getClaims.mockResolvedValue({ data: { claims: admitted }, error: null })
})
afterEach(() => vi.unstubAllEnvs())

describe("verifiedAppUserId with FINNACALC_REQUIRE_TOTP_MFA unset (legacy rollout default)", () => {
    it("keeps accepting a valid first-factor session so installed builds keep working", async () => {
        m.getClaims.mockResolvedValue({ data: { claims: { ...admitted, aal: "aal1", amr: [{ method: "password" }] } }, error: null })
        expect(await verifiedAppUserId(request())).toBe(USER)
        expect(m.getClaims).not.toHaveBeenCalled()
    })
    it("still rejects a missing or invalid token", async () => {
        expect(await verifiedAppUserId(request({}))).toBeNull()
        m.getUser.mockResolvedValue({ data: { user: null }, error: { message: "bad jwt" } })
        expect(await verifiedAppUserId(request())).toBeNull()
    })
    it("treats any value other than the exact string true as off", async () => {
        vi.stubEnv("FINNACALC_REQUIRE_TOTP_MFA", "1")
        m.getClaims.mockResolvedValue({ data: { claims: { ...admitted, aal: "aal1" } }, error: null })
        expect(await verifiedAppUserId(request())).toBe(USER)
    })
})

describe("verifiedAppUserId with FINNACALC_REQUIRE_TOTP_MFA=true", () => {
    beforeEach(() => vi.stubEnv("FINNACALC_REQUIRE_TOTP_MFA", "true"))

    it("admits an aal2 session verified with an authenticator app, checking the same token both ways", async () => {
        expect(await verifiedAppUserId(request())).toBe(USER)
        expect(m.tokens).toEqual(["user:the-token", "claims:the-token"])
    })
    it("refuses the bare string form of amr, which GoTrue does not issue", async () => {
        m.getClaims.mockResolvedValue({ data: { claims: { ...admitted, amr: ["password", "totp"] } }, error: null })
        expect(await verifiedAppUserId(request())).toBeNull()
    })
    it.each([
        ["a provisional aal1 session", { ...admitted, aal: "aal1", amr: [{ method: "password" }] }],
        ["aal2 reached with a phone factor", { ...admitted, amr: [{ method: "password" }, { method: "mfa/phone" }] }],
        ["aal2 with a near-miss method name", { ...admitted, amr: [{ method: "mfa/totp" }] }],
        ["aal2 claims for a different subject", { ...admitted, sub: "22222222-2222-2222-2222-222222222222" }],
        ["an anonymous or service role", { ...admitted, role: "anon" }],
        ["missing amr", { ...admitted, amr: undefined }],
        ["missing aal", { ...admitted, aal: undefined }],
        ["a missing session id", { ...admitted, session_id: undefined }],
        ["a totp entry without a timestamp", { ...admitted, amr: [{ method: "totp" }] }],
    ])("rejects %s", async (_label, claims) => {
        m.getClaims.mockResolvedValue({ data: { claims }, error: null })
        expect(await verifiedAppUserId(request())).toBeNull()
    })
    it("rejects when claim verification fails even though the user lookup succeeded", async () => {
        m.getClaims.mockResolvedValue({ data: null, error: { message: "Invalid JWT signature" } })
        expect(await verifiedAppUserId(request())).toBeNull()
    })
    it("rejects when the user lookup fails even though the claims look admitted", async () => {
        m.getUser.mockResolvedValue({ data: { user: null }, error: { message: "session not found" } })
        expect(await verifiedAppUserId(request())).toBeNull()
        expect(m.getClaims).not.toHaveBeenCalled()
    })
    it("fails closed when verification throws", async () => {
        m.getClaims.mockRejectedValue(new Error("network"))
        expect(await verifiedAppUserId(request())).toBeNull()
    })
    it.each([
        ["an assurance header", { Authorization: "Bearer the-token", "x-finnacalc-aal": "aal2", "x-mfa": "totp" }, "https://app.finnacalc.com/api/x"],
        ["an assurance query", { Authorization: "Bearer the-token" }, "https://app.finnacalc.com/api/x?aal=aal2&mfa=totp"],
        ["an assurance cookie", { Authorization: "Bearer the-token", Cookie: "fc_session=1; aal=aal2; mfa=totp" }, "https://app.finnacalc.com/api/x"],
    ])("ignores %s on a provisional session", async (_label, headers, url) => {
        m.getClaims.mockResolvedValue({ data: { claims: { ...admitted, aal: "aal1", amr: [{ method: "password" }] } }, error: null })
        expect(await verifiedAppUserId(request(headers, url))).toBeNull()
    })
    it("never reads a token from a cookie or query string", async () => {
        expect(await verifiedAppUserId(request({ Cookie: "sb-access-token=the-token" }, "https://app.finnacalc.com/api/x?access_token=the-token"))).toBeNull()
        expect(m.getUser).not.toHaveBeenCalled()
    })
})

describe("verifiedAppUser with a caller-supplied client", () => {
    it("verifies with that client and returns the full user", async () => {
        vi.stubEnv("FINNACALC_REQUIRE_TOTP_MFA", "true")
        const client = { auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: USER, identities: [] } }, error: null }), getClaims: vi.fn().mockResolvedValue({ data: { claims: admitted }, error: null }) } }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const user = await verifiedAppUser(request(), client as any)
        expect(user?.id).toBe(USER)
        expect(client.auth.getClaims).toHaveBeenCalledWith("the-token")
        expect(m.getUser).not.toHaveBeenCalled()
    })
})
