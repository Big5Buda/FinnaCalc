import { describe, expect, it } from "vitest"
import {
    amrHasTotp, claimsSatisfyTotp, freshTotpLabel, groupSecret, normalizeTotpCode, qrImageSource,
    sessionAssurance, sessionIdentity, unverifiedJwtPayload, verifiedTotpFactors,
} from "../mfa-claims"

const USER = "11111111-1111-1111-1111-111111111111"
function jwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    return `${encode({ alg: "ES256", typ: "JWT" })}.${encode(payload)}.signature`
}
const NOW = 1_800_000_000
const admitted = { sub: USER, role: "authenticated", aal: "aal2", session_id: "s1", exp: NOW + 600, amr: [{ method: "oauth", timestamp: 1 }, { method: "totp", timestamp: 2 }] }

describe("amrHasTotp / claimsSatisfyTotp", () => {
    it("requires the exact totp method", () => {
        expect(amrHasTotp([{ method: "totp", timestamp: 1 }])).toBe(true)
        expect(amrHasTotp(["totp"])).toBe(false)
        expect(amrHasTotp([{ method: "totp" }])).toBe(false)
        expect(amrHasTotp([{ method: "totp", timestamp: 0 }])).toBe(false)
        expect(amrHasTotp([{ method: "totp", timestamp: "2" }])).toBe(false)
        expect(amrHasTotp([{ method: "mfa/phone" }, "otp", { method: "TOTP" }])).toBe(false)
        expect(amrHasTotp("totp")).toBe(false)
        expect(amrHasTotp(null)).toBe(false)
    })
    it("requires subject, role, aal2 and totp together", () => {
        expect(claimsSatisfyTotp(admitted, USER)).toBe(true)
        expect(claimsSatisfyTotp(admitted, "someone-else")).toBe(false)
        expect(claimsSatisfyTotp({ ...admitted, aal: "aal1" }, USER)).toBe(false)
        expect(claimsSatisfyTotp({ ...admitted, role: "service_role" }, USER)).toBe(false)
        expect(claimsSatisfyTotp({ ...admitted, session_id: "" }, USER)).toBe(false)
        expect(claimsSatisfyTotp({ ...admitted, session_id: undefined }, USER)).toBe(false)
        expect(claimsSatisfyTotp(null, USER)).toBe(false)
        expect(claimsSatisfyTotp(admitted, "")).toBe(false)
    })
})

describe("sessionAssurance", () => {
    it("separates no session, provisional and admitted sessions", () => {
        expect(sessionAssurance(null, NOW)).toBe("none")
        expect(sessionAssurance({ access_token: jwt(admitted), user: { id: USER } }, NOW)).toBe("verified")
        expect(sessionAssurance({ access_token: jwt({ ...admitted, aal: "aal1", amr: [{ method: "password", timestamp: 1 }] }), user: { id: USER } }, NOW)).toBe("provisional")
    })
    it("does not admit an expired token before the SDK refreshes it", () => {
        expect(sessionAssurance({ access_token: jwt({ ...admitted, exp: NOW - 1 }), user: { id: USER } }, NOW)).toBe("expired")
        expect(sessionAssurance({ access_token: jwt({ ...admitted, exp: undefined }), user: { id: USER } }, NOW)).toBe("expired")
    })
    it("fails closed on unreadable tokens and on a token for another user", () => {
        expect(sessionAssurance({ access_token: "not-a-jwt", user: { id: USER } }, NOW)).toBe("provisional")
        expect(sessionAssurance({ access_token: jwt(admitted), user: { id: "other" } }, NOW)).toBe("provisional")
        expect(sessionAssurance({ access_token: jwt(admitted), user: null }, NOW)).toBe("provisional")
        expect(sessionAssurance({ access_token: jwt({ ...admitted, session_id: undefined }), user: { id: USER } }, NOW)).toBe("provisional")
        expect(unverifiedJwtPayload("a.%%%.c")).toBeNull()
    })
    it("keeps the same identity across refresh and promotion, but not across accounts", () => {
        const before = sessionIdentity({ access_token: jwt({ ...admitted, aal: "aal1" }), user: { id: USER } })
        expect(sessionIdentity({ access_token: jwt(admitted), user: { id: USER } })).toBe(before)
        expect(before).toBe(`${USER}:s1`)
        expect(sessionIdentity({ access_token: jwt({ ...admitted, sub: "b", session_id: "s2" }), user: { id: "b" } })).not.toBe(before)
    })
    it("has no identity when the user or session id is unknown", () => {
        expect(sessionIdentity({ access_token: jwt({ ...admitted, session_id: undefined }), user: { id: USER } })).toBe("")
        expect(sessionIdentity({ access_token: jwt(admitted), user: { id: "other" } })).toBe("")
        expect(sessionIdentity({ access_token: "garbage", user: { id: USER } })).toBe("")
    })
})

describe("factor selection", () => {
    const factors = [
        { id: "phone-1", factor_type: "phone", status: "verified", created_at: "2026-01-01" },
        { id: "totp-pending", factor_type: "totp", status: "unverified", created_at: "2026-02-01" },
        { id: "totp-phone", factor_type: "totp", status: "verified", friendly_name: "Work phone", created_at: "2026-03-01" },
        { id: "totp-first", factor_type: "totp", status: "verified", created_at: "2026-01-15" },
    ]
    it("lists only verified authenticator factors, oldest first, for the chooser", () => {
        expect(verifiedTotpFactors(factors)).toEqual([
            { id: "totp-first", label: "Authenticator 1" },
            { id: "totp-phone", label: "Work phone" },
        ])
        expect(verifiedTotpFactors(factors.slice(0, 2))).toEqual([])
    })
    it("labels each new setup uniquely", () => {
        expect(freshTotpLabel(() => 0)).toBe("FinnaCalc web 000000")
        expect(freshTotpLabel(() => 0.5)).not.toBe(freshTotpLabel(() => 0.25))
    })
})

describe("codes, keys and QR", () => {
    it("accepts exactly six digits", () => {
        expect(normalizeTotpCode("123 456")).toBe("123456")
        expect(normalizeTotpCode("12345")).toBeNull()
        expect(normalizeTotpCode("1234567")).toBeNull()
        expect(normalizeTotpCode("12a456")).toBeNull()
    })
    it("groups the manual key in fours", () => {
        expect(groupSecret("ABCDEFGHIJKLMNOP")).toBe("ABCD EFGH IJKL MNOP")
    })
    it("re-encodes the SDK's SVG as an image-only data URL", () => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>'
        const src = qrImageSource(`data:image/svg+xml;utf-8,${svg}`)
        expect(src).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
        expect(qrImageSource(svg)).toBe(src)
        expect(src).not.toContain("<")
    })
    it("refuses anything that is not plainly an SVG", () => {
        expect(qrImageSource("https://qr.example/render?secret=x")).toBeNull()
        expect(qrImageSource("data:text/html,<svg></svg>")).toBeNull()
        expect(qrImageSource("<html><svg></svg></html>")).toBeNull()
        expect(qrImageSource(undefined)).toBeNull()
    })
})
