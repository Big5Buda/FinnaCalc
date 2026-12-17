import { beforeEach, describe, expect, it, vi } from "vitest"
import { StaleAuthError, TotpSession, totpErrorMessage, type MfaApi } from "../totp-session"
import { admittedIdentity, beginFirstFactor, isCurrentAttempt, resetAdmissionForTests, signOutPending } from "../auth-admission"

const A = "aaaaaaaa-0000-0000-0000-000000000001"
const B = "bbbbbbbb-0000-0000-0000-000000000002"
const exp = Math.floor(Date.now() / 1000) + 3600
function jwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    return `${encode({ alg: "ES256" })}.${encode(payload)}.sig`
}
function session(user: string, sessionId: string, admitted = false) {
    const amr = admitted ? [{ method: "password", timestamp: 1 }, { method: "totp", timestamp: 2 }] : [{ method: "password", timestamp: 1 }]
    return { access_token: jwt({ sub: user, role: "authenticated", session_id: sessionId, exp, aal: admitted ? "aal2" : "aal1", amr }), user: { id: user } }
}
function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => { resolve = r })
    return { promise, resolve }
}

let mfa: { [K in keyof MfaApi]: ReturnType<typeof vi.fn> }
let totp: TotpSession

beforeEach(() => {
    mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { all: [] }, error: null }),
        enroll: vi.fn().mockResolvedValue({ data: { id: "f-new", totp: { qr_code: "data:image/svg+xml;utf-8,<svg viewBox=\"0 0 1 1\"></svg>", secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/FinnaCalc" } }, error: null }),
        challenge: vi.fn().mockResolvedValue({ data: { id: "c1" }, error: null }),
        verify: vi.fn().mockResolvedValue({ data: session(A, "s1", true), error: null }),
    }
    totp = new TotpSession(() => mfa as unknown as MfaApi, () => "FinnaCalc web test")
    resetAdmissionForTests()
})

describe("observe", () => {
    it("classifies sessions without calling Supabase", () => {
        expect(totp.observe(null).assurance).toBe("none")
        expect(totp.observe(session(A, "s1")).assurance).toBe("provisional")
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("verified")
        expect(Object.values(mfa).every((fn) => fn.mock.calls.length === 0)).toBe(true)
    })
    it("treats a session with no readable identity as provisional, never verified", () => {
        const noSessionId = { ...session(A, "s1", true), access_token: jwt({ sub: A, role: "authenticated", exp, aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] }) }
        expect(totp.observe(noSessionId)).toEqual({ assurance: "provisional", identity: "" })
    })
})

describe("prepare", () => {
    it("challenges a verified factor and offers a chooser when there are several", async () => {
        mfa.listFactors.mockResolvedValue({ data: { all: [
            { id: "f2", factor_type: "totp", status: "verified", friendly_name: "Tablet", created_at: "2026-02" },
            { id: "f1", factor_type: "totp", status: "verified", friendly_name: "Phone", created_at: "2026-01" },
            { id: "p1", factor_type: "phone", status: "verified", created_at: "2025-01" },
        ] }, error: null })
        totp.observe(session(A, "s1"))
        expect(await totp.prepare()).toEqual({ kind: "challenge", factors: [{ id: "f1", label: "Phone" }, { id: "f2", label: "Tablet" }] })
        expect(mfa.enroll).not.toHaveBeenCalled()
    })
    it("enrolls once per session and reuses the same setup on remount", async () => {
        totp.observe(session(A, "s1"))
        const [first, second] = await Promise.all([totp.prepare(), totp.prepare()])
        expect(first).toBe(second)
        expect(await totp.prepare()).toBe(first)
        expect(mfa.enroll).toHaveBeenCalledTimes(1)
        expect(mfa.enroll).toHaveBeenCalledWith({ factorType: "totp", issuer: "FinnaCalc", friendlyName: "FinnaCalc web test" })
        expect(first).toMatchObject({ kind: "enroll", factorId: "f-new", secret: "JBSWY3DPEHPK3PXP" })
        expect(first.kind === "enroll" && first.qrSrc?.startsWith("data:image/svg+xml;charset=utf-8,%3Csvg")).toBe(true)
    })
    it("leaves another device's pending factor alone and never unenrolls", async () => {
        mfa.listFactors.mockResolvedValue({ data: { all: [{ id: "elsewhere", factor_type: "totp", status: "unverified" }] }, error: null })
        totp.observe(session(A, "s1"))
        expect(await totp.prepare()).toMatchObject({ kind: "enroll", factorId: "f-new" })
        expect("unenroll" in mfa).toBe(false)
    })
    it("starts a fresh setup after an account switch", async () => {
        totp.observe(session(A, "s1"))
        await totp.prepare()
        totp.observe(session(B, "s2"))
        mfa.enroll.mockResolvedValue({ data: { id: "f-b", totp: { qr_code: "", secret: "B", uri: "otpauth://b" } }, error: null })
        expect(await totp.prepare()).toMatchObject({ factorId: "f-b" })
        expect(mfa.enroll).toHaveBeenCalledTimes(2)
    })
    it("drops a setup that finished after sign-out", async () => {
        const listed = deferred<{ data: { all: never[] }; error: null }>()
        mfa.listFactors.mockReturnValue(listed.promise)
        totp.observe(session(A, "s1"))
        const pending = totp.prepare()
        totp.beginSignOut()
        listed.resolve({ data: { all: [] }, error: null })
        await expect(pending).rejects.toBeInstanceOf(StaleAuthError)
        expect(mfa.enroll).not.toHaveBeenCalled()
    })
    it("refuses to prepare without a provisional session", async () => {
        await expect(totp.prepare()).rejects.toBeInstanceOf(StaleAuthError)
    })
})

describe("verify", () => {
    it("challenges then verifies the code and returns the admitted session", async () => {
        totp.observe(session(A, "s1"))
        const admitted = await totp.verify("f1", "123 456")
        expect(mfa.challenge).toHaveBeenCalledWith({ factorId: "f1" })
        expect(mfa.verify).toHaveBeenCalledWith({ factorId: "f1", challengeId: "c1", code: "123456" })
        expect(totp.observe(admitted).assurance).toBe("verified")
    })
    it("rejects a malformed code before contacting Supabase", async () => {
        totp.observe(session(A, "s1"))
        await expect(totp.verify("f1", "12345")).rejects.toThrow("six-digit")
        expect(mfa.challenge).not.toHaveBeenCalled()
    })
    it("explains a wrong code without echoing it", async () => {
        mfa.verify.mockResolvedValue({ data: null, error: { code: "mfa_verification_failed", status: 422, message: "Invalid TOTP code entered" } })
        totp.observe(session(A, "s1"))
        const failure = await totp.verify("f1", "000000").then(() => new Error("resolved"), (e: Error) => e)
        expect(failure.message).toContain("didn’t match")
        expect(failure.message).not.toContain("000000")
    })
    it("discards a verification that resolves after sign-out", async () => {
        const result = deferred<{ data: ReturnType<typeof session>; error: null }>()
        mfa.verify.mockReturnValue(result.promise)
        totp.observe(session(A, "s1"))
        const pending = totp.verify("f1", "123456")
        await vi.waitFor(() => expect(mfa.verify).toHaveBeenCalled())
        totp.beginSignOut()
        result.resolve({ data: session(A, "s1", true), error: null })
        await expect(pending).rejects.toBeInstanceOf(StaleAuthError)
    })
    it("discards a verification when the account switched mid-flight", async () => {
        const challenge = deferred<{ data: { id: string }; error: null }>()
        mfa.challenge.mockReturnValue(challenge.promise)
        totp.observe(session(A, "s1"))
        const pending = totp.verify("f1", "123456")
        totp.observe(session(B, "s2"))
        challenge.resolve({ data: { id: "c1" }, error: null })
        await expect(pending).rejects.toBeInstanceOf(StaleAuthError)
        expect(mfa.verify).not.toHaveBeenCalled()
    })
    it("refuses a proof bound to a different session than the one that asked", async () => {
        mfa.verify.mockResolvedValue({ data: session(A, "other-session", true), error: null })
        totp.observe(session(A, "s1"))
        await expect(totp.verify("f1", "123456")).rejects.toBeInstanceOf(StaleAuthError)
    })
    it("refuses a returned token that is not aal2 with totp", async () => {
        mfa.verify.mockResolvedValue({ data: session(A, "s1", false), error: null })
        totp.observe(session(A, "s1"))
        await expect(totp.verify("f1", "123456")).rejects.toThrow()
    })
})

describe("admission across sign-out", () => {
    it("admits only a verified session, and withdraws on a provisional one", () => {
        totp.observe(session(A, "s1", true))
        expect(admittedIdentity()).toBe(`${A}:s1`)
        totp.observe(session(A, "s1"))
        expect(admittedIdentity()).toBe("")
    })
    it("keeps admission across a token refresh of the same session", () => {
        totp.observe(session(A, "s1", true))
        totp.observe({ ...session(A, "s1", true) })
        expect(admittedIdentity()).toBe(`${A}:s1`)
    })
    it("ignores an SDK event that re-announces a verified session after sign-out began", () => {
        totp.observe(session(A, "s1"))
        const token = totp.beginSignOut()
        // mfa.verify saves and emits MFA_CHALLENGE_VERIFIED before it resolves.
        expect(totp.observe(session(A, "s1", true))).toEqual({ assurance: "none", identity: "" })
        expect(admittedIdentity()).toBe("")
        totp.settleSignOut(token, true)
        expect(totp.observe(null).assurance).toBe("none")
        expect(admittedIdentity()).toBe("")
    })
    it("refuses a new sign-in while the SDK sign-out is still pending, so a queued old verify cannot re-admit", () => {
        totp.observe(session(A, "s1"))
        const token = totp.beginSignOut()
        expect(signOutPending()).toBe(true)
        // The sign-in form remounts and the user submits again before the SDK settles.
        expect(beginFirstFactor()).toBeNull()
        // The older mfa.verify, queued ahead of the SDK sign-out, now saves and announces.
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("none")
        expect(admittedIdentity()).toBe("")
        // The queued sign-out removes the session and settles.
        totp.observe(null)
        totp.settleSignOut(token, true)
        expect(signOutPending()).toBe(false)
        const attempt = beginFirstFactor()
        expect(attempt).not.toBeNull()
        expect(isCurrentAttempt(attempt!)).toBe(true)
    })
    it("invalidates a first-factor attempt when a sign-out begins during it", () => {
        const attempt = beginFirstFactor()!
        totp.beginSignOut()
        expect(isCurrentAttempt(attempt)).toBe(false)
    })
    it("ends the pending phase on a failed sign-out but keeps admission blocked until a new sign-in", () => {
        totp.observe(session(A, "s1", true))
        const token = totp.beginSignOut()
        totp.settleSignOut(token, false)
        expect(signOutPending()).toBe(false)
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("none")
        expect(beginFirstFactor()).not.toBeNull()
    })
    it("withdraws API admission for an expired token and restores it only on a verified refresh", () => {
        totp.observe(session(A, "s1", true))
        expect(admittedIdentity()).toBe(`${A}:s1`)
        const stale = { ...session(A, "s1", true), access_token: jwt({ sub: A, role: "authenticated", session_id: "s1", exp: 1, aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] }) }
        expect(totp.observe(stale).assurance).toBe("expired")
        expect(admittedIdentity()).toBe("")
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("verified")
        expect(admittedIdentity()).toBe(`${A}:s1`)
    })
    it("keeps the block when sign-out could not clear the SDK session", () => {
        totp.observe(session(A, "s1", true))
        const token = totp.beginSignOut()
        totp.settleSignOut(token, false)
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("none")
        expect(admittedIdentity()).toBe("")
        // Only an explicit new sign-in lifts it.
        beginFirstFactor()
        expect(totp.observe(session(B, "s2", true)).assurance).toBe("verified")
        expect(admittedIdentity()).toBe(`${B}:s2`)
    })
    it("does not let an older sign-out's settlement lift a newer block", () => {
        const first = totp.beginSignOut()
        totp.beginSignOut()
        totp.settleSignOut(first, true)
        expect(totp.observe(session(A, "s1", true)).assurance).toBe("none")
    })
    it("moves admission to the new account on a switch, never keeping the old one", () => {
        totp.observe(session(A, "s1", true))
        totp.observe(session(B, "s2"))
        expect(admittedIdentity()).toBe("")
        totp.observe(session(B, "s2", true))
        expect(admittedIdentity()).toBe(`${B}:s2`)
    })
})

describe("unsupported factors", () => {
    it("sends an account whose only verified factor is not TOTP to support instead of enrolling", async () => {
        mfa.listFactors.mockResolvedValue({ data: { all: [{ id: "sms", factor_type: "phone", status: "verified" }] }, error: null })
        totp.observe(session(A, "s1"))
        expect(await totp.prepare()).toEqual({ kind: "unsupported" })
        expect(mfa.enroll).not.toHaveBeenCalled()
    })
})

describe("totpErrorMessage", () => {
    it("maps rate limits and expiry to plain sentences", () => {
        expect(totpErrorMessage({ status: 429 })).toContain("Too many attempts")
        expect(totpErrorMessage({ code: "mfa_challenge_expired" })).toContain("expired")
        expect(totpErrorMessage({ message: "secret JBSWY3DP leaked" })).not.toContain("JBSWY3DP")
    })
})
