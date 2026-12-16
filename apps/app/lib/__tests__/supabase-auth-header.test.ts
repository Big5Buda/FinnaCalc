import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co"
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon"
    return { getSession: vi.fn() }
})
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ auth: { getSession: m.getSession } }) }))
import { supabaseAuthHeader } from "../supabase"
import { admitSession, beginSignOut, resetAdmissionForTests } from "../auth-admission"

const USER = "11111111-1111-1111-1111-111111111111"
function token(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    return `${encode({ alg: "ES256" })}.${encode(payload)}.sig`
}
const base = { sub: USER, role: "authenticated", session_id: "s1", exp: Math.floor(Date.now() / 1000) + 600 }

beforeEach(() => {
    m.getSession.mockReset()
    resetAdmissionForTests()
    admitSession(`${USER}:s1`)
})

describe("supabaseAuthHeader", () => {
    it("withholds a verified token the browser has not admitted, such as one saved during sign-out", async () => {
        const access = token({ ...base, aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] })
        m.getSession.mockResolvedValue({ data: { session: { access_token: access, user: { id: USER } } } })
        beginSignOut()
        expect(await supabaseAuthHeader()).toEqual({})
    })
    it("withholds a verified token for a different session than the admitted one", async () => {
        const access = token({ ...base, session_id: "s2", aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] })
        m.getSession.mockResolvedValue({ data: { session: { access_token: access, user: { id: USER } } } })
        expect(await supabaseAuthHeader()).toEqual({})
    })
    it("attaches the token of an admitted aal2 TOTP session", async () => {
        const access = token({ ...base, aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] })
        m.getSession.mockResolvedValue({ data: { session: { access_token: access, user: { id: USER } } } })
        expect(await supabaseAuthHeader()).toEqual({ Authorization: `Bearer ${access}` })
    })
    it("never offers a provisional session's token to the API", async () => {
        m.getSession.mockResolvedValue({ data: { session: { access_token: token({ ...base, aal: "aal1", amr: [{ method: "oauth", timestamp: 1 }] }), user: { id: USER } } } })
        expect(await supabaseAuthHeader()).toEqual({})
    })
    it("never offers an expired token", async () => {
        m.getSession.mockResolvedValue({ data: { session: { access_token: token({ ...base, exp: 1, aal: "aal2", amr: [{ method: "totp", timestamp: 2 }] }), user: { id: USER } } } })
        expect(await supabaseAuthHeader()).toEqual({})
    })
    it("is empty when signed out or when the session read fails", async () => {
        m.getSession.mockResolvedValue({ data: { session: null } })
        expect(await supabaseAuthHeader()).toEqual({})
        m.getSession.mockImplementation(async () => { throw new Error("lock") })
        expect(await supabaseAuthHeader()).toEqual({})
    })
})
