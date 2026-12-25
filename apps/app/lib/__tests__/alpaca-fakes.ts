/**
 * Test doubles for Alpaca Connect: an in-memory store that mirrors the
 * transitions in supabase/alpaca_connections.sql, and a fake Alpaca HTTP
 * service. Not a test file itself (vitest only collects *.test.ts).
 */
import { randomBytes, randomUUID } from "node:crypto"
import type { AlpacaConfig, AlpacaEnvironment } from "../alpaca/config"
import type { AlpacaDeps } from "../alpaca/deps"
import type {
    AlpacaStore, BeginRedeemResult, CallbackClaim, CallbackResult, ConnectionMark, FinishRedeemOutcome,
    PaperOrderClaim, PaperOrderClaimInput, PaperOrderRow, PaperOrderUpdate, StoredConnection, VerifiedGrant,
} from "../alpaca/store"

type AttemptStatus = "pending" | "exchanging" | "authorized" | "redeeming" | "redeemed"
    | "denied" | "failed" | "expired" | "superseded" | "canceled"

interface Attempt {
    id: string; userId: string; environment: AlpacaEnvironment; stateHash: string
    status: AttemptStatus; failureCode: string | null; codeCiphertext: string | null
    createdAt: number; expiresAt: number
}

interface ConnectionRow extends StoredConnection { userId: string; attemptCreatedAt: number }
interface OrderRow extends PaperOrderRow { userId: string; providerOrderId: string | null; providerStatus: string | null }

const UNFINISHED: AttemptStatus[] = ["pending", "exchanging", "authorized", "redeeming"]

export class MemoryAlpacaStore implements AlpacaStore {
    clock = Date.parse("2026-12-15T15:00:00Z")
    private seq = 0
    attempts = new Map<string, Attempt>()
    connections = new Map<string, ConnectionRow>()
    orders = new Map<string, OrderRow>()
    fail = false

    private tick() { return this.clock + (this.seq++) / 1000 }
    private guard() { if (this.fail) throw new Error("fixture storage failure") }

    async beginAttempt(i: { attemptId: string; userId: string; environment: AlpacaEnvironment; stateHash: string; ttlSeconds: number }) {
        this.guard()
        for (const a of this.attempts.values()) {
            if (a.userId === i.userId && a.environment === i.environment && UNFINISHED.includes(a.status)) {
                a.status = "superseded"; a.codeCiphertext = null
            }
        }
        const now = this.tick()
        this.attempts.set(i.attemptId, {
            id: i.attemptId, userId: i.userId, environment: i.environment, stateHash: i.stateHash,
            status: "pending", failureCode: null, codeCiphertext: null, createdAt: now, expiresAt: this.clock + i.ttlSeconds * 1000,
        })
    }

    async claimCallback(stateHash: string): Promise<CallbackClaim | null> {
        this.guard()
        const a = [...this.attempts.values()].find((x) => x.stateHash === stateHash)
        if (!a) return null
        const base = { attemptId: a.id, userId: a.userId, environment: a.environment }
        if (a.status !== "pending") return { ...base, outcome: "used" }
        if (a.expiresAt <= this.clock) { a.status = "expired"; return { ...base, outcome: "expired" } }
        a.status = "exchanging"
        return { ...base, outcome: "claimed" }
    }

    async completeCallback(attemptId: string, result: CallbackResult) {
        this.guard()
        const a = this.attempts.get(attemptId)
        if (!a || a.status !== "exchanging") return false
        a.status = result.status
        a.failureCode = result.status === "authorized" ? null : result.failureCode
        a.codeCiphertext = result.status === "authorized" ? result.codeCiphertext : null
        return true
    }

    async beginRedeem(attemptId: string, userId: string): Promise<BeginRedeemResult> {
        this.guard()
        const none = { codeCiphertext: null, accountId: null, accountNumber: null, failureCode: null }
        const a = this.attempts.get(attemptId)
        if (!a || a.userId !== userId) return { outcome: "not_found", environment: null, ...none }
        const env = a.environment
        if (a.status === "redeemed") {
            const c = this.connections.get(`${userId}:${env}`)
            return c && c.attemptId === a.id
                ? { outcome: "connected", environment: env, ...none, accountId: c.accountId, accountNumber: c.accountNumber }
                : { outcome: "superseded", environment: env, ...none }
        }
        if ((["pending", "exchanging", "authorized"].includes(a.status) && a.expiresAt <= this.clock)
            || (a.status === "redeeming" && a.expiresAt + 60_000 <= this.clock)) {
            a.status = "expired"; a.codeCiphertext = null
            return { outcome: "expired", environment: env, ...none }
        }
        if (["pending", "exchanging", "redeeming"].includes(a.status)) return { outcome: "pending", environment: env, ...none }
        if (a.status !== "authorized") return { outcome: a.status as BeginRedeemResult["outcome"], environment: env, ...none, failureCode: a.failureCode }
        const code = a.codeCiphertext
        a.status = "redeeming"; a.codeCiphertext = null
        return { outcome: "exchange", environment: env, ...none, codeCiphertext: code }
    }

    async finishRedeem(attemptId: string, userId: string, grant: VerifiedGrant): Promise<FinishRedeemOutcome> {
        this.guard()
        const a = this.attempts.get(attemptId)
        if (!a || a.userId !== userId) return "not_found"
        if (a.status !== "redeeming") return (["superseded", "canceled", "expired"].includes(a.status) ? a.status : "superseded") as FinishRedeemOutcome
        const key = `${userId}:${a.environment}`
        const c = this.connections.get(key)
        if (c && c.attemptCreatedAt > a.createdAt) { a.status = "superseded"; return "superseded" }
        const now = new Date(this.clock).toISOString()
        this.connections.set(key, {
            userId, environment: a.environment, attemptId: a.id, attemptCreatedAt: a.createdAt,
            accountId: grant.accountId, accountNumber: grant.accountNumber, scope: grant.scope,
            tokenCiphertext: grant.tokenCiphertext, status: "active", lastFailureCode: null, lastFailureAt: null,
            lastVerifiedAt: now, connectedAt: now,
        })
        a.status = "redeemed"
        return "connected"
    }

    async failRedeem(attemptId: string, userId: string, failureCode: string) {
        this.guard()
        const a = this.attempts.get(attemptId)
        if (a && a.userId === userId && a.status === "redeeming") { a.status = "failed"; a.failureCode = failureCode }
    }

    async loadConnections(userId: string): Promise<StoredConnection[]> {
        this.guard()
        return [...this.connections.values()].filter((c) => c.userId === userId).map((c) => {
            const { userId: _u, attemptCreatedAt: _a, ...rest } = c
            return { ...rest }
        })
    }

    async markConnection(userId: string, environment: AlpacaEnvironment, attemptId: string, mark: ConnectionMark) {
        this.guard()
        const c = this.connections.get(`${userId}:${environment}`)
        if (!c || c.attemptId !== attemptId) return
        const now = new Date(this.clock).toISOString()
        c.lastFailureCode = mark.failureCode
        c.lastFailureAt = mark.failureCode ? now : null
        if (mark.status) c.status = mark.status
        if (mark.verified) c.lastVerifiedAt = now
    }

    async disconnect(userId: string, environment: AlpacaEnvironment) {
        this.guard()
        for (const a of this.attempts.values()) {
            if (a.userId === userId && a.environment === environment && UNFINISHED.includes(a.status)) {
                a.status = "canceled"; a.codeCiphertext = null
            }
        }
        return this.connections.delete(`${userId}:${environment}`)
    }

    async claimPaperOrder(i: PaperOrderClaimInput): Promise<PaperOrderClaim> {
        this.guard()
        const c = this.connections.get(`${i.userId}:paper`)
        if (!c || c.attemptId !== i.connectionAttemptId || c.accountId !== i.accountId) {
            return { outcome: "stale_connection", state: null, failureCode: null }
        }
        const key = `${i.accountId}:${i.clientOrderId}`
        const o = this.orders.get(key)
        if (!o) {
            this.orders.set(key, {
                accountId: i.accountId, clientOrderId: i.clientOrderId, userId: i.userId, symbol: i.symbol, side: i.side,
                qty: i.qty, payloadHash: i.payloadHash, state: "submitting", failureCode: null,
                providerOrderId: null, providerStatus: null,
            })
            return { outcome: "claimed", state: "submitting", failureCode: null }
        }
        if (o.userId !== i.userId || o.payloadHash !== i.payloadHash) return { outcome: "conflict", state: o.state, failureCode: o.failureCode }
        return { outcome: "existing", state: o.state, failureCode: o.failureCode }
    }

    async loadPaperOrder(userId: string, accountId: string, clientOrderId: string): Promise<PaperOrderRow | null> {
        this.guard()
        const o = this.orders.get(`${accountId}:${clientOrderId}`)
        if (!o || o.userId !== userId) return null
        return { accountId: o.accountId, clientOrderId: o.clientOrderId, symbol: o.symbol, side: o.side, qty: o.qty, payloadHash: o.payloadHash, state: o.state, failureCode: o.failureCode }
    }

    async updatePaperOrder(userId: string, accountId: string, clientOrderId: string, u: PaperOrderUpdate) {
        this.guard()
        const o = this.orders.get(`${accountId}:${clientOrderId}`)
        if (!o || o.userId !== userId) return
        o.state = u.state
        if (u.providerOrderId !== undefined) o.providerOrderId = u.providerOrderId
        if (u.providerStatus !== undefined) o.providerStatus = u.providerStatus
        if (u.failureCode !== undefined) o.failureCode = u.failureCode
    }
}

export interface Call { url: string; method: string; redirect: RequestInit["redirect"]; auth: string | null; body: string | null }

interface FakeAccount {
    env: AlpacaEnvironment
    id: string
    number: string
    status: string
    cash: unknown
    equity: unknown
    buyingPower: unknown
    tradingBlocked: boolean
    noShorting: boolean
    positions: Array<Record<string, unknown>>
    orders: Array<Record<string, unknown>>
}

/** Fake Alpaca: token endpoint plus paper and live Trading API origins. */
export class FakeAlpaca {
    calls: Call[] = []
    codes = new Map<string, { token: string; scope: string }>()
    tokens = new Map<string, FakeAccount>()
    revoked = new Set<string>()
    assets = new Map<string, Record<string, unknown>>([
        ["AAPL", { symbol: "AAPL", class: "us_equity", exchange: "NASDAQ", status: "active", tradable: true, fractionable: true }],
        ["SPY", { symbol: "SPY", class: "us_equity", exchange: "ARCA", status: "active", tradable: true }],
        ["GRAYX", { symbol: "GRAYX", class: "us_equity", exchange: "OTC", status: "active", tradable: true }],
        ["DEAD", { symbol: "DEAD", class: "us_equity", exchange: "NYSE", status: "inactive", tradable: false }],
    ])
    /** Next POST /v2/orders behaviour. */
    postMode: "normal" | "network_after_landing" | "network_before_landing" | "status_500_after_landing" | "reject_403" = "normal"
    lookupMode: "normal" | "network" = "normal"
    private orderSeq = 0

    /** Registers an authorization code that yields a token for an account. */
    grant(env: AlpacaEnvironment, code: string, scope: string, account: Partial<FakeAccount> = {}): FakeAccount {
        const token = `tok_${randomBytes(6).toString("hex")}`
        const acct: FakeAccount = {
            env, id: account.id ?? randomUUID(), number: account.number ?? (env === "paper" ? "PA123" : "LV456"),
            status: "ACTIVE", cash: "100000.123456789", equity: "100250.5", buyingPower: "200000", tradingBlocked: false,
            noShorting: true, positions: [], orders: [], ...account,
        }
        this.codes.set(code, { token, scope })
        this.tokens.set(token, acct)
        return acct
    }

    tokenFor(accountId: string) {
        return [...this.tokens.entries()].find(([, a]) => a.id === accountId)?.[0]
    }

    fetch = async (input: string, init: RequestInit): Promise<Response> => {
        const headers = new Headers(init.headers)
        const call: Call = {
            url: input, method: init.method ?? "GET", redirect: init.redirect,
            auth: headers.get("authorization"), body: typeof init.body === "string" ? init.body : null,
        }
        this.calls.push(call)
        const url = new URL(input)
        if (url.toString() === "https://api.alpaca.markets/oauth/token") {
            const form = new URLSearchParams(call.body ?? "")
            const grant = this.codes.get(form.get("code") ?? "")
            if (!grant || form.get("grant_type") !== "authorization_code") return Response.json({ message: "invalid code SECRET" }, { status: 400 })
            this.codes.delete(form.get("code")!)
            return Response.json({ access_token: grant.token, token_type: "bearer", scope: grant.scope })
        }
        const env: AlpacaEnvironment | null = url.origin === "https://paper-api.alpaca.markets" ? "paper"
            : url.origin === "https://api.alpaca.markets" ? "live" : null
        if (!env) throw new Error(`unexpected host ${url.origin}`)
        const token = call.auth?.replace(/^Bearer /, "") ?? ""
        const acct = this.tokens.get(token)
        if (!acct || acct.env !== env || this.revoked.has(token)) return Response.json({ message: "unauthorized" }, { status: 401 })
        const path = url.pathname
        if (call.method === "GET" && path === "/v2/account") {
            return Response.json({
                id: acct.id, account_number: acct.number, status: acct.status, currency: "USD", cash: acct.cash,
                equity: acct.equity, buying_power: acct.buyingPower, trading_blocked: acct.tradingBlocked,
                account_blocked: false, trade_suspended_by_user: false, pattern_day_trader: false,
            })
        }
        if (call.method === "GET" && path === "/v2/account/configurations") return Response.json({ no_shorting: acct.noShorting })
        if (call.method === "GET" && path === "/v2/positions") return Response.json(acct.positions)
        if (call.method === "GET" && path.startsWith("/v2/positions/")) {
            const p = acct.positions.find((x) => x.symbol === decodeURIComponent(path.slice(14)))
            return p ? Response.json(p) : Response.json({ message: "position does not exist" }, { status: 404 })
        }
        if (call.method === "GET" && path.startsWith("/v2/assets/")) {
            const a = this.assets.get(decodeURIComponent(path.slice(11)))
            return a ? Response.json(a) : Response.json({ message: "not found" }, { status: 404 })
        }
        if (call.method === "GET" && path === "/v2/orders:by_client_order_id") {
            if (this.lookupMode === "network") throw new TypeError("fetch failed")
            const o = acct.orders.find((x) => x.client_order_id === url.searchParams.get("client_order_id"))
            return o ? Response.json(o) : Response.json({ message: "order not found" }, { status: 404 })
        }
        if (call.method === "GET" && path === "/v2/orders") return Response.json(acct.orders)
        if (call.method === "POST" && path === "/v2/orders") {
            const body = JSON.parse(call.body ?? "{}")
            if (acct.orders.some((o) => o.client_order_id === body.client_order_id)) {
                return Response.json({ message: "client_order_id must be unique" }, { status: 422 })
            }
            const mode = this.postMode
            this.postMode = "normal"
            if (mode === "network_before_landing") throw new TypeError("fetch failed")
            if (mode === "reject_403") return Response.json({ message: "insufficient buying power" }, { status: 403 })
            const order = {
                id: `ord_${++this.orderSeq}`, client_order_id: body.client_order_id, symbol: body.symbol, side: body.side,
                type: body.type, order_type: body.type, time_in_force: body.time_in_force, qty: body.qty ?? null, notional: body.notional ?? null,
                limit_price: body.limit_price ?? null,
                filled_qty: "0", filled_avg_price: null, status: "accepted", submitted_at: "2026-12-15T15:00:01Z",
            }
            acct.orders.push(order)
            if (mode === "network_after_landing") throw new TypeError("socket hang up")
            if (mode === "status_500_after_landing") return Response.json({ message: "internal" }, { status: 500 })
            return Response.json(order)
        }
        return Response.json({ message: "not found" }, { status: 404 })
    }
}

export const TEST_CONFIG: AlpacaConfig = {
    clientId: "client-123",
    clientSecret: "secret-xyz",
    redirectUri: "https://app.finnacalc.com/api/alpaca/connect/callback",
    encryptionKey: Buffer.alloc(32, 7),
}

export function makeDeps(store: MemoryAlpacaStore, alpaca: FakeAlpaca, overrides: Partial<AlpacaDeps> = {}): AlpacaDeps {
    return {
        config: TEST_CONFIG,
        store,
        fetch: alpaca.fetch,
        verifyUser: async (req) => {
            const auth = req.headers.get("authorization") ?? ""
            return auth.startsWith("Bearer user:") ? auth.slice("Bearer user:".length) : null
        },
        newId: randomUUID,
        newState: () => randomBytes(32).toString("base64url"),
        ...overrides,
    }
}

export function request(method: string, path: string, user: string | null, body?: unknown): Request {
    return new Request(`https://app.finnacalc.com${path}`, {
        method,
        headers: { ...(user ? { Authorization: `Bearer user:${user}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    })
}
