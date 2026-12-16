vi.mock("@/lib/connection-inactivity",()=>({verifiedInactivityPlan:async()=>state.free?"free":"monthly",annualCleanupIO:{},repairConfirmedCleanup:vi.fn()}))
vi.mock("@/lib/connection-activity", async (original) => ({...await original<typeof import("../connection-activity")>(), connectionLinkGuard: vi.fn().mockResolvedValue(null)}))
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { createHmac } from "node:crypto"
import { NextRequest } from "next/server"

type Row = { user_id: string; st_user_id: string; st_user_secret: string; client_id: string; last_seen_at?: string }
const state = vi.hoisted(() => ({
    rows: [] as Row[], writes: vi.fn(), rpc: vi.fn(),
    account: "app-user", dbError: false, free: false,
    /** Simulates the pre-isolation schema: primary key user_id alone. */
    legacyPrimaryKey: false,
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: async () => state.account }))
vi.mock("@/lib/paid-feature-access", () => ({ paidFeatureError: async () => state.free ? Response.json({}, { status: 403 }) : null }))
type Filter = (row: Row) => boolean
function builder(filters: Filter[] = []): any {
    const result = () => state.dbError
        ? { data: null, error: { message: "fixture storage failure" } }
        : { data: state.rows.filter(row => filters.every(f => f(row))).map(row => ({ ...row })), error: null }
    return {
        eq: (column: keyof Row, value: unknown) => builder([...filters, row => row[column] === value]),
        lte: (column: keyof Row, value: string) => builder([...filters, row => String(row[column]) <= value]),
        limit: async () => result(),
        maybeSingle: async () => {
            const { data, error } = result()
            if (error) return { data, error }
            if (data!.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows" } }
            return { data: data![0] ?? null, error: null }
        },
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject),
    }
}
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({
    from: () => ({
        select: () => builder(),
        insert: async (row: Row) => {
            state.writes(row)
            const conflict = state.rows.some(r => r.st_user_id === row.st_user_id || (r.user_id === row.user_id
                && (state.legacyPrimaryKey || r.client_id === row.client_id)))
            if (conflict) return { error: { code: "23505", message: "duplicate key value" } }
            state.rows.push({ ...row })
            return { error: null }
        },
    }),
    rpc: async (name: string, args: { p_user_id: string; p_client_id: string; p_st_user_id: string }) => {
        state.rpc(name, args)
        const row = state.rows.find(r => r.user_id === args.p_user_id && r.client_id === args.p_client_id)
        if (!row) return { error: null }
        if (row.st_user_id !== args.p_st_user_id) return { error: { message: "snaptrade_session_owner_changed" } }
        state.rows.splice(state.rows.indexOf(row), 1)
        return { error: null }
    },
}) }))

/** Original pair (SNAPTRADE_CLIENT_ID): the Test key, active while the flag is off. */
const testKey = "test-fixture"
/** NEXT pair: the production key, active only with SNAPTRADE_USE_PRODUCTION_KEY=true. */
const prodKey = "production-fixture"
const originalAdapter = axios.defaults.adapter
let calls: InternalAxiosRequestConfig[]
let deletionStatus: number
function seed(clientId: string, stUserId = `existing-${clientId}`) {
    const row = { user_id: state.account, st_user_id: stUserId, st_user_secret: `secret-${stUserId}`, client_id: clientId, last_seen_at: "2020-01-01T00:00:00Z" }
    state.rows.push(row)
    return { ...row }
}
const rowFor = (clientId: string) => state.rows.find(r => r.user_id === state.account && r.client_id === clientId)
function request(path: string, body = {}) {
    return new NextRequest(`https://example.test/api/${path}`, { method: "POST", body: JSON.stringify(body) })
}
const clientOf = (call: InternalAxiosRequestConfig) => new URL(call.url!, "https://api.snaptrade.com").searchParams.get("clientId")
beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    state.rows = []; state.dbError = false; state.account = "app-user"; state.free = false; state.legacyPrimaryKey = false
    calls = []; deletionStatus = 200
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.test")
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-service-role")
    vi.stubEnv("CRON_SECRET", "fixture-cron")
    vi.stubEnv("SNAPTRADE_CLIENT_ID", testKey)
    vi.stubEnv("SNAPTRADE_CONSUMER_KEY", "fixture-test-key")
    vi.stubEnv("SNAPTRADE_NEXT_CLIENT_ID", prodKey)
    vi.stubEnv("SNAPTRADE_NEXT_CONSUMER_KEY", "fixture-production-key")
    // Current operating state: the Test key is active.
    vi.stubEnv("SNAPTRADE_USE_PRODUCTION_KEY", "false")
    // Actual installed SDK builds/signs requests. Its transport never reaches a network.
    axios.defaults.adapter = async (config) => {
        calls.push(config)
        await Promise.resolve()
        let data: unknown = []
        if (config.url?.includes("registerUser")) data = { userId: JSON.parse(config.data).userId, userSecret: "new-fixture-secret" }
        if (config.url?.includes("/login")) data = { redirectURI: "https://example.test/portal" }
        const response = { config, status: 200, statusText: "OK", headers: new AxiosHeaders(), data }
        if (config.url?.includes("deleteUser") && deletionStatus !== 200) {
            response.status = deletionStatus
            throw new AxiosError("Fixture rejection", undefined, config, undefined, response)
        }
        return response
    }
})
afterEach(() => { axios.defaults.adapter = originalAdapter; vi.unstubAllEnvs(); vi.restoreAllMocks() })

function expectRequestsOwnedBy(clientId: string) {
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(clientOf(call)).toBe(clientId)
}
const activate = (clientId: string) => vi.stubEnv("SNAPTRADE_USE_PRODUCTION_KEY", clientId === prodKey ? "true" : "false")
const cron = async () => {
    const { GET } = await import("../../app/api/cron/prune-connections/route")
    return (await GET(new NextRequest("https://example.test/api/cron/prune-connections", {
        headers: { authorization: "Bearer fixture-cron" },
    }))).json()
}

describe("SnapTrade active-key session isolation", () => {
    it.each([testKey, prodKey])("reuses an existing %s session while that key is active", async (clientId) => {
        activate(clientId)
        const original = seed(clientId)
        const other = seed(clientId === testKey ? prodKey : testKey)
        const { POST } = await import("../../app/api/snaptrade/connect/route")
        expect((await POST(request("snaptrade/connect"))).status).toBe(200)
        const { GET } = await import("../../app/api/snaptrade/accounts/route")
        expect((await GET(new NextRequest("https://example.test/api/snaptrade/accounts"))).status).toBe(200)
        expectRequestsOwnedBy(clientId)
        expect(rowFor(clientId)).toEqual(original)
        expect(rowFor(other.client_id)).toEqual(other)
        expect(state.writes).not.toHaveBeenCalled()
        expect(calls.some(c => c.url?.includes("registerUser"))).toBe(false)
    })
    it("gives a user with only a production mapping a separate Test session and preserves the production row", async () => {
        const production = seed(prodKey)
        const { POST } = await import("../../app/api/snaptrade/connect/route")
        expect((await POST(request("snaptrade/connect"))).status).toBe(200)
        expectRequestsOwnedBy(testKey)
        expect(calls.some(c => c.url?.includes("registerUser"))).toBe(true)
        expect(rowFor(prodKey)).toEqual(production)
        expect(rowFor(testKey)).toMatchObject({ client_id: testKey, st_user_secret: "new-fixture-secret" })
        expect(state.rows).toHaveLength(2)
        expect(state.rpc).not.toHaveBeenCalled()
    })
    it("reads nothing from an inactive key's mapping", async () => {
        const production = seed(prodKey)
        const { GET } = await import("../../app/api/snaptrade/accounts/route")
        const response = await GET(new NextRequest("https://example.test/api/snaptrade/accounts"))
        expect(await response.json()).toMatchObject({ connected: false, accounts: [], positions: [] })
        expect(calls).toHaveLength(0)
        expect(state.rows).toEqual([production])
    })
    it("returns to the preserved production session when the production key is reactivated", async () => {
        const production = seed(prodKey); seed(testKey)
        activate(prodKey)
        const { loadSession } = await import("../snaptrade-session")
        expect(await loadSession(state.account)).toEqual({ userId: production.st_user_id, userSecret: production.st_user_secret, clientId: prodKey })
    })
    it("registers a new user only on the active key and stores that ownership", async () => {
        const { resolveOrCreateSession } = await import("../snaptrade-session")
        const session = await resolveOrCreateSession(state.account)
        expect(session.clientId).toBe(testKey)
        expect(rowFor(testKey)?.st_user_id).toBe(session.userId)
        expectRequestsOwnedBy(testKey)
        expect(await resolveOrCreateSession(state.account)).toEqual(session)
        expect(calls).toHaveLength(1)
    })
    it.each(["", "false", "TRUE", "1"])("uses the original Test key when production flag is %s", async flag => {
        vi.stubEnv("SNAPTRADE_USE_PRODUCTION_KEY", flag)
        const { resolveOrCreateSession } = await import("../snaptrade-session")
        expect((await resolveOrCreateSession(state.account)).clientId).toBe(testKey)
        expectRequestsOwnedBy(testKey)
    })
    it("concurrent first connects keep one session and delete the losing registration", async () => {
        const { resolveOrCreateSession } = await import("../snaptrade-session")
        const [a, b] = await Promise.all([resolveOrCreateSession(state.account), resolveOrCreateSession(state.account)])
        expect(a).toEqual(b)
        expect(state.rows).toHaveLength(1)
        const registered = calls.filter(c => c.url?.includes("registerUser")).map(c => JSON.parse(c.data).userId)
        const deleted = calls.filter(c => c.url?.includes("deleteUser")).map(c => new URL(c.url!, "https://api.snaptrade.com").searchParams.get("userId"))
        expect(registered).toHaveLength(2)
        expect(deleted).toEqual(registered.filter(id => id !== a.userId))
        expectRequestsOwnedBy(testKey)
    })
    it("fails closed on the pre-isolation schema and removes its unreferenced registration", async () => {
        state.legacyPrimaryKey = true
        const production = seed(prodKey)
        vi.spyOn(console, "error").mockImplementation(() => {})
        const { resolveOrCreateSession } = await import("../snaptrade-session")
        await expect(resolveOrCreateSession(state.account)).rejects.toThrow()
        expect(state.rows).toEqual([production])
        expect(calls.map(c => c.url?.includes("registerUser") ? "register" : c.url?.includes("deleteUser") ? "delete" : "other")).toEqual(["register", "delete"])
        expectRequestsOwnedBy(testKey)
    })
    it("fails closed when the active key's credentials are incomplete, never using the other key", async () => {
        activate(prodKey); vi.stubEnv("SNAPTRADE_NEXT_CONSUMER_KEY", "")
        const original = seed(testKey)
        const { loadSession, resolveOrCreateSession } = await import("../snaptrade-session")
        await expect(loadSession(state.account)).rejects.toThrow("not configured")
        await expect(resolveOrCreateSession(state.account)).rejects.toThrow("not configured")
        const { GET } = await import("../../app/api/snaptrade/accounts/route")
        expect((await GET(new NextRequest("https://example.test/api/snaptrade/accounts"))).status).not.toBe(200)
        expect(calls).toHaveLength(0)
        expect(state.writes).not.toHaveBeenCalled()
        expect(state.rows).toEqual([original])
    })
    it("rejects conflicting keys assigned to the same client ID", async () => {
        seed(testKey); vi.stubEnv("SNAPTRADE_NEXT_CLIENT_ID", testKey)
        const { loadSession } = await import("../snaptrade-session")
        await expect(loadSession(state.account)).rejects.toThrow("conflicts")
        expect(calls).toHaveLength(0)
    })
    it("disconnect revokes only the active key's session and preserves the other key's row", async () => {
        const production = seed(prodKey); const test = seed(testKey)
        const { POST } = await import("../../app/api/snaptrade/disconnect/route")
        expect((await POST(request("snaptrade/disconnect"))).status).toBe(200)
        expectRequestsOwnedBy(testKey)
        expect(calls).toHaveLength(1)
        expect(state.rpc).toHaveBeenCalledExactlyOnceWith("delete_snaptrade_session", {
            p_user_id: state.account, p_client_id: testKey, p_st_user_id: test.st_user_id,
        })
        expect(state.rows).toEqual([production])
    })
    it("disconnect with only an inactive mapping touches nothing", async () => {
        const production = seed(prodKey)
        const { POST } = await import("../../app/api/snaptrade/disconnect/route")
        expect((await POST(request("snaptrade/disconnect"))).status).toBe(200)
        expect(calls).toHaveLength(0)
        expect(state.rpc).not.toHaveBeenCalled()
        expect(state.rows).toEqual([production])
    })
    it.each([testKey, prodKey])("accepts an actual SDK404 retry only from active owner %s", async clientId => {
        activate(clientId); const row = seed(clientId); deletionStatus = 404
        const { POST } = await import("../../app/api/snaptrade/disconnect/route")
        expect((await POST(request("snaptrade/disconnect"))).status).toBe(200)
        expectRequestsOwnedBy(clientId)
        expect(state.rpc).toHaveBeenCalledWith("delete_snaptrade_session", {
            p_user_id: state.account, p_client_id: clientId, p_st_user_id: row.st_user_id,
        })
        expect(state.rows).toHaveLength(0)
    })
    it("retains credentials after owner-key authorization failure", async () => {
        seed(testKey); deletionStatus = 403
        vi.spyOn(console, "error").mockImplementation(() => {})
        const { POST } = await import("../../app/api/snaptrade/disconnect/route")
        expect((await POST(request("snaptrade/disconnect"))).status).toBe(500)
        expectRequestsOwnedBy(testKey)
        expect(state.rows).toHaveLength(1)
        expect(state.rpc).not.toHaveBeenCalled()
    })
    it("exact-owner deletes never remove another key's row or a replacement session", async () => {
        const production = seed(prodKey, "shared-looking-id"); const test = seed(testKey)
        const { deleteSession } = await import("../snaptrade-session")
        await expect(deleteSession(state.account, { clientId: testKey, userId: "stale-user" })).rejects.toThrow("owner_changed")
        await deleteSession(state.account, { clientId: testKey, userId: "shared-looking-id" }).catch(() => {})
        expect(state.rows).toEqual([production, test])
    })
    it("dormant cleanup removes only the active key's session", async () => {
        const production = seed(prodKey); const test = seed(testKey); state.free = true; deletionStatus = 404
        expect(await cron()).toMatchObject({ freeRemoved: 1, errors: 0 })
        expectRequestsOwnedBy(testKey)
        expect(state.rpc).toHaveBeenCalledExactlyOnceWith("delete_snaptrade_session", {
            p_user_id: state.account, p_client_id: testKey, p_st_user_id: test.st_user_id,
        })
        expect(state.rows).toEqual([production])
    })
    it("dormant cleanup never touches an inactive production-only mapping", async () => {
        const production = seed(prodKey); state.free = true
        expect(await cron()).toMatchObject({ freeRemoved: 0, errors: 0 })
        expect(calls).toHaveLength(0)
        expect(state.rpc).not.toHaveBeenCalled()
        expect(state.rows).toEqual([production])
    })
    it("dormant cleanup removes nothing when the active key is unavailable", async () => {
        activate(prodKey); vi.stubEnv("SNAPTRADE_NEXT_CONSUMER_KEY", "")
        const production = seed(prodKey); const test = seed(testKey); state.free = true
        await cron()
        expect(calls).toHaveLength(0)
        expect(state.rpc).not.toHaveBeenCalled()
        expect(state.rows).toEqual([production, test])
    })
    it("serves the broker catalog from the active key only", async () => {
        seed(prodKey)
        const { GET } = await import("../../app/api/snaptrade/brokerages/route")
        const req = new NextRequest("https://example.test/api/snaptrade/brokerages")
        await GET(req); await GET(req)
        expect(calls).toHaveLength(1)
        expectRequestsOwnedBy(testKey)
        vi.resetModules(); activate(prodKey)
        const next = await import("../../app/api/snaptrade/brokerages/route")
        await next.GET(req)
        expect(calls).toHaveLength(2)
        expect(clientOf(calls[1])).toBe(prodKey)
    })
})

describe("SnapTrade webhook namespaces", () => {
    async function webhook(key: string, userId: string, override: Record<string, unknown> = {}) {
        const payload = { eventTimestamp: new Date().toISOString(), eventType: "CONNECTION_ADDED", userId, ...override }
        const sorted = Object.fromEntries(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b)))
        const signature = createHmac("sha256", key).update(JSON.stringify(sorted)).digest("base64")
        const { POST } = await import("../../app/api/snaptrade/webhook/route")
        return POST(new NextRequest("https://example.test/api/snaptrade/webhook", {
            method: "POST", headers: { signature }, body: JSON.stringify(payload),
        }))
    }
    const keyOf: Record<string, string> = { [testKey]: "fixture-test-key", [prodKey]: "fixture-production-key" }
    it.each([testKey, prodKey])("accepts %s signatures for that key's own users, active or not", async (clientId) => {
        const row = seed(clientId); vi.spyOn(console, "info").mockImplementation(() => {})
        expect((await webhook(keyOf[clientId], row.st_user_id)).status).toBe(200)
        expect(state.rpc).not.toHaveBeenCalled()
        expect(state.writes).not.toHaveBeenCalled()
    })
    it("rejects a valid signature from a different key than the user's owner", async () => {
        const production = seed(prodKey); const test = seed(testKey)
        expect((await webhook("fixture-test-key", production.st_user_id)).status).toBe(403)
        expect((await webhook("fixture-production-key", test.st_user_id)).status).toBe(403)
    })
    it("ignores unknown/deleted users without recreating a binding", async () => {
        expect((await webhook("fixture-test-key", "deleted-user")).status).toBe(200)
        expect(state.writes).not.toHaveBeenCalled()
    })
    it("rejects forged and stale events", async () => {
        const row = seed(testKey)
        expect((await webhook("forged-fixture-key", row.st_user_id)).status).toBe(401)
        expect((await webhook("fixture-test-key", row.st_user_id, { eventTimestamp: "2020-01-01T00:00:00Z" })).status).toBe(400)
    })
    it("retries storage uncertainty without acting on the event", async () => {
        const row = seed(testKey); state.dbError = true
        expect((await webhook("fixture-test-key", row.st_user_id)).status).toBe(503)
    })
})

it("approves only explicitly configured existing credential namespaces without changing registration selection", async () => {
    activate(prodKey)
    const { isTradingKeyApproved, activeSnapTradeClientId } = await import("../snaptrade")
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_CLIENT_IDS", "")
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "")
    expect(isTradingKeyApproved(testKey)).toBe(false); expect(isTradingKeyApproved(prodKey)).toBe(false)
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "original")
    expect(isTradingKeyApproved(testKey)).toBe(true); expect(isTradingKeyApproved(prodKey)).toBe(false)
    expect(activeSnapTradeClientId()).toBe(prodKey)
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "next")
    expect(isTradingKeyApproved(testKey)).toBe(false); expect(isTradingKeyApproved(prodKey)).toBe(true)
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "original,typo")
    expect(isTradingKeyApproved(testKey)).toBe(false)
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "*")
    expect(isTradingKeyApproved(testKey)).toBe(false)
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_CLIENT_IDS", "arbitrary-client")
    expect(isTradingKeyApproved("arbitrary-client")).toBe(false)
    expect(calls).toHaveLength(0)
})
it("namespace approval cannot authorize missing or conflicting credentials", async () => {
    vi.stubEnv("SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES", "original")
    vi.stubEnv("SNAPTRADE_CONSUMER_KEY", "")
    let st = await import("../snaptrade")
    expect(st.isTradingKeyApproved(testKey)).toBe(false)
    vi.resetModules(); vi.stubEnv("SNAPTRADE_CONSUMER_KEY", "fixture-original")
    vi.stubEnv("SNAPTRADE_NEXT_CLIENT_ID", testKey); vi.stubEnv("SNAPTRADE_NEXT_CONSUMER_KEY", "conflicting-fixture")
    st = await import("../snaptrade")
    expect(st.isTradingKeyApproved(testKey)).toBe(false)
    expect(calls).toHaveLength(0)
})

it("safe namespace labels follow actual stored credential ownership without key cutover", async () => {
    activate(prodKey)
    const { snapTradeKeyNamespace, activeSnapTradeClientId } = await import("../snaptrade")
    expect(snapTradeKeyNamespace(testKey)).toBe("original")
    expect(snapTradeKeyNamespace(prodKey)).toBe("next")
    expect(activeSnapTradeClientId()).toBe(prodKey)
    expect(() => snapTradeKeyNamespace("unknown-client")).toThrow()
    expect(calls).toHaveLength(0)
})
it("safe namespace classification rejects conflicting credential slots", async () => {
    vi.stubEnv("SNAPTRADE_NEXT_CLIENT_ID", testKey)
    vi.stubEnv("SNAPTRADE_NEXT_CONSUMER_KEY", "conflicting-fixture")
    const { snapTradeKeyNamespace } = await import("../snaptrade")
    expect(() => snapTradeKeyNamespace(testKey)).toThrow()
    expect(calls).toHaveLength(0)
})
