import { describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { readAlpacaConfig } from "../alpaca/config"
import { codePurpose, decryptSecret, encryptSecret, sha256Hex, tokenPurpose } from "../alpaca/crypto"
import { connectCallback, finishConnect, startConnect } from "../alpaca/connect"
import { disconnect, getAccounts, getPositions } from "../alpaca/accounts"
import { AlpacaLiveWriteForbidden, alpacaRequest, grantedScopeAllowed } from "../alpaca/http"
import { decimalString } from "../alpaca/normalize"
import type { AlpacaEnvironment } from "../alpaca/config"
import { FakeAlpaca, MemoryAlpacaStore, makeDeps, request, TEST_CONFIG } from "./alpaca-fakes"

function setup() {
    const store = new MemoryAlpacaStore()
    const alpaca = new FakeAlpaca()
    const deps = makeDeps(store, alpaca)
    return { store, alpaca, deps }
}

async function start(deps: ReturnType<typeof setup>["deps"], user: string, environment: AlpacaEnvironment) {
    const res = await startConnect(request("POST", "/api/alpaca/connect/start", user, { environment }), deps)
    expect(res.status).toBe(200)
    const body = await res.json()
    const url = new URL(body.authorizationUrl)
    return { attemptId: body.attemptId as string, state: url.searchParams.get("state")!, url }
}

async function callback(deps: ReturnType<typeof setup>["deps"], query: Record<string, string>) {
    const res = await connectCallback(request("GET", `/api/alpaca/connect/callback?${new URLSearchParams(query)}`, null), deps)
    expect(res.status).toBe(303)
    return new URL(res.headers.get("location")!)
}

async function finish(deps: ReturnType<typeof setup>["deps"], user: string, attemptId: string) {
    const res = await finishConnect(request("POST", "/api/alpaca/connect/finish", user, { attemptId }), deps)
    return { status: res.status, body: await res.json() }
}

async function link(ctx: ReturnType<typeof setup>, user: string, environment: AlpacaEnvironment, scope = environment === "paper" ? "trading" : "", account = {}) {
    const s = await start(ctx.deps, user, environment)
    const code = `code_${environment}_${Math.random().toString(36).slice(2)}`
    const acct = ctx.alpaca.grant(environment, code, scope, account)
    await callback(ctx.deps, { code, state: s.state })
    const f = await finish(ctx.deps, user, s.attemptId)
    return { ...f, acct, attemptId: s.attemptId }
}

describe("Alpaca connect start", () => {
    it("fails closed without configuration or a verified user", async () => {
        const { store, alpaca, deps } = setup()
        expect((await startConnect(request("POST", "/x", "u1", { environment: "paper" }), { ...deps, config: null })).status).toBe(503)
        expect((await startConnect(request("POST", "/x", "u1", { environment: "paper" }), { ...deps, store: null })).status).toBe(503)
        expect((await startConnect(request("POST", "/x", null, { environment: "paper" }), deps)).status).toBe(401)
        expect((await startConnect(request("POST", "/x", "u1", { environment: "sandbox" }), deps)).status).toBe(400)
        expect(store.attempts.size).toBe(0)
        expect(alpaca.calls).toHaveLength(0)
    })

    it("asks paper for trading only and live for no scope, storing only the state hash", async () => {
        const { store, deps } = setup()
        const paper = await start(deps, "u1", "paper")
        expect(paper.url.origin + paper.url.pathname).toBe("https://app.alpaca.markets/oauth/authorize")
        expect(paper.url.searchParams.get("env")).toBe("paper")
        expect(paper.url.searchParams.get("scope")).toBe("trading")
        expect(paper.url.searchParams.get("response_type")).toBe("code")
        expect(paper.url.searchParams.get("redirect_uri")).toBe(TEST_CONFIG.redirectUri)
        const live = await start(deps, "u1", "live")
        expect(live.url.searchParams.get("env")).toBe("live")
        expect(live.url.searchParams.has("scope")).toBe(false)
        expect(paper.state).not.toBe(live.state)
        const stored = store.attempts.get(paper.attemptId)!
        expect(stored.stateHash).toBe(sha256Hex(paper.state))
        expect(JSON.stringify([...store.attempts.values()])).not.toContain(paper.state)
    })

    it("rejects malformed configuration", () => {
        const good = {
            ALPACA_OAUTH_CLIENT_ID: "id", ALPACA_OAUTH_CLIENT_SECRET: "s",
            ALPACA_OAUTH_REDIRECT_URI: "https://app.finnacalc.com/api/alpaca/connect/callback",
            ALPACA_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
        }
        expect(readAlpacaConfig(good)).not.toBeNull()
        expect(readAlpacaConfig({ ...good, ALPACA_OAUTH_REDIRECT_URI: "http://app.finnacalc.com/api/alpaca/connect/callback" })).toBeNull()
        expect(readAlpacaConfig({ ...good, ALPACA_OAUTH_REDIRECT_URI: "https://evil.example/cb" })).toBeNull()
        expect(readAlpacaConfig({ ...good, ALPACA_TOKEN_ENCRYPTION_KEY: Buffer.alloc(16, 1).toString("base64") })).toBeNull()
        expect(readAlpacaConfig({ ...good, ALPACA_OAUTH_CLIENT_SECRET: "" })).toBeNull()
    })
})

describe("Alpaca connect callback and finish", () => {
    it("links paper end to end; the app redirect carries only the attempt id", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "paper")
        const acct = ctx.alpaca.grant("paper", "code-abc", "trading")
        const location = await callback(ctx.deps, { code: "code-abc", state: s.state })
        expect(`${location.protocol}//${location.host}`).toBe("finnacalc://alpaca-connect")
        expect([...location.searchParams.keys()]).toEqual(["attemptId"])
        expect(location.searchParams.get("attemptId")).toBe(s.attemptId)
        // The callback itself makes no provider call; the code is stored encrypted.
        expect(ctx.alpaca.calls).toHaveLength(0)
        const stored = ctx.store.attempts.get(s.attemptId)!
        expect(stored.codeCiphertext).not.toContain("code-abc")
        expect(decryptSecret(TEST_CONFIG.encryptionKey, codePurpose(s.attemptId), stored.codeCiphertext!)).toBe("code-abc")

        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f).toEqual({ status: 200, body: { state: "connected", environment: "paper", accountId: acct.id, accountNumber: "PA123" } })
        expect(ctx.store.attempts.get(s.attemptId)!.codeCiphertext).toBeNull()
        const conn = ctx.store.connections.get("u1:paper")!
        const token = ctx.alpaca.tokenFor(acct.id)!
        expect(conn.tokenCiphertext).not.toContain(token)
        expect(decryptSecret(TEST_CONFIG.encryptionKey, tokenPurpose("u1", "paper"), conn.tokenCiphertext)).toBe(token)
        // The token went only to the fixed paper origin, with redirects refused.
        const apiCalls = ctx.alpaca.calls.filter((c) => !c.url.endsWith("/oauth/token"))
        expect(apiCalls.map((c) => [c.method, c.url, c.redirect])).toEqual([["GET", "https://paper-api.alpaca.markets/v2/account", "error"]])
        expect(ctx.alpaca.calls[0].redirect).toBe("error")

        // Retrying finish after success is idempotent and calls nothing.
        const callsBefore = ctx.alpaca.calls.length
        expect((await finish(ctx.deps, "u1", s.attemptId)).body.state).toBe("connected")
        expect(ctx.alpaca.calls.length).toBe(callsBefore)
    })

    it("refuses an unknown or replayed state without touching the provider", async () => {
        const ctx = setup()
        expect((await callback(ctx.deps, { code: "c", state: "x".repeat(43) })).searchParams.get("error")).toBe("invalid_request")
        expect((await callback(ctx.deps, { code: "c", state: "short" })).searchParams.get("error")).toBe("invalid_request")
        const s = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "first", "trading")
        await callback(ctx.deps, { code: "first", state: s.state })
        // Replay with a different (attacker) code: nothing is recorded.
        ctx.alpaca.grant("paper", "attacker", "trading", { id: "attacker-account" })
        const replay = await callback(ctx.deps, { code: "attacker", state: s.state })
        expect(replay.searchParams.get("attemptId")).toBe(s.attemptId)
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.status).toBe(200)
        expect(f.body.accountId).not.toBe("attacker-account")
    })

    it("binds the attempt to the user who started it", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "code-1", "trading")
        await callback(ctx.deps, { code: "code-1", state: s.state })
        const stolen = await finish(ctx.deps, "intruder", s.attemptId)
        expect(stolen.status).toBe(404)
        expect(stolen.body.error).toBe("attempt_not_found")
        expect(ctx.alpaca.calls).toHaveLength(0)
        expect(ctx.store.connections.size).toBe(0)
        expect((await finish(ctx.deps, "u1", s.attemptId)).status).toBe(200)
        expect((await finishConnect(request("POST", "/x", null, { attemptId: s.attemptId }), ctx.deps)).status).toBe(401)
    })

    it("records provider denial; finish reports it and links nothing", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "live")
        const location = await callback(ctx.deps, { error: "access_denied", state: s.state })
        expect(location.searchParams.get("attemptId")).toBe(s.attemptId)
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.status).toBe(409)
        expect(f.body).toMatchObject({ error: "authorization_denied", state: "denied", retryable: false })
        expect(ctx.store.connections.size).toBe(0)
    })

    it("reports pending before the callback arrives", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "paper")
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.status).toBe(409)
        expect(f.body).toMatchObject({ state: "pending", retryable: true })
    })

    it("expires attempts after ten minutes", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "late", "trading")
        await callback(ctx.deps, { code: "late", state: s.state })
        ctx.store.clock += 11 * 60_000
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.status).toBe(410)
        expect(ctx.store.attempts.get(s.attemptId)!.codeCiphertext).toBeNull()
        expect(ctx.alpaca.calls).toHaveLength(0)
    })

    it("rejects a live grant carrying a write scope and a paper grant with account:write", async () => {
        const ctx = setup()
        const live = await link(ctx, "u1", "live", "trading")
        expect(live.status).toBe(409)
        expect(live.body).toMatchObject({ error: "connect_failed", reason: "scope_mismatch" })
        const paper = await link(ctx, "u1", "paper", "account:write trading")
        expect(paper.body).toMatchObject({ error: "connect_failed", reason: "scope_mismatch" })
        expect(ctx.store.connections.size).toBe(0)
        // Neither token was ever sent to a Trading API origin.
        expect(ctx.alpaca.calls.every((c) => c.url.endsWith("/oauth/token"))).toBe(true)
        expect(grantedScopeAllowed("live", "")).toBe(true)
        expect(grantedScopeAllowed("live", "data")).toBe(true)
        expect(grantedScopeAllowed("live", "account:write")).toBe(false)
        expect(grantedScopeAllowed("paper", "trading data")).toBe(true)
        expect(grantedScopeAllowed("paper", "")).toBe(false)
        expect(grantedScopeAllowed("paper", "trading admin")).toBe(false)
    })

    it("fails when the token cannot verify an account at the environment's origin", async () => {
        const ctx = setup()
        // A live-account token presented for a paper attempt is refused by the paper origin.
        const s = await start(ctx.deps, "u1", "paper")
        const acct = ctx.alpaca.grant("live", "cross", "trading")
        await callback(ctx.deps, { code: "cross", state: s.state })
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.body).toMatchObject({ error: "connect_failed", reason: "account_verification_failed" })
        expect(ctx.store.connections.size).toBe(0)
        expect(ctx.alpaca.calls.some((c) => c.url.startsWith("https://api.alpaca.markets/v2"))).toBe(false)
        expect(acct.env).toBe("live")
    })

    it("never lets an older attempt overwrite a newer connection", async () => {
        const ctx = setup()
        const older = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "old-code", "trading", { id: "old-account" })
        const newer = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "new-code", "trading", { id: "new-account" })
        await callback(ctx.deps, { code: "new-code", state: newer.state })
        expect((await finish(ctx.deps, "u1", newer.attemptId)).body.accountId).toBe("new-account")
        // The superseded attempt's callback is refused and its finish never connects.
        await callback(ctx.deps, { code: "old-code", state: older.state })
        const late = await finish(ctx.deps, "u1", older.attemptId)
        expect(late.body.state).toBe("superseded")
        expect(ctx.store.connections.get("u1:paper")!.accountId).toBe("new-account")
    })

    it("an attempt superseded during its token exchange cannot store its token", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "paper")
        ctx.alpaca.grant("paper", "racing", "trading", { id: "racing-account" })
        await callback(ctx.deps, { code: "racing", state: s.state })
        const realFetch = ctx.alpaca.fetch
        const deps = makeDeps(ctx.store, ctx.alpaca, {
            fetch: async (url, init) => {
                if (url.endsWith("/oauth/token")) await start(ctx.deps, "u1", "paper")
                return realFetch(url, init)
            },
        })
        const f = await finish(deps, "u1", s.attemptId)
        expect(f.body.state).toBe("superseded")
        expect(ctx.store.connections.size).toBe(0)
    })

    it("a disconnect cancels unfinished attempts so they cannot reconnect", async () => {
        const ctx = setup()
        const s = await start(ctx.deps, "u1", "live")
        ctx.alpaca.grant("live", "pre-disconnect", "")
        await callback(ctx.deps, { code: "pre-disconnect", state: s.state })
        const res = await disconnect(request("POST", "/api/alpaca/live/disconnect", "u1", {}), ctx.deps, "live")
        expect(res.status).toBe(200)
        const f = await finish(ctx.deps, "u1", s.attemptId)
        expect(f.body.state).toBe("canceled")
        expect(ctx.store.connections.size).toBe(0)
    })

    it("keeps paper and live linked independently", async () => {
        const ctx = setup()
        const paper = await link(ctx, "u1", "paper")
        const live = await link(ctx, "u1", "live")
        expect(paper.status).toBe(200)
        expect(live.status).toBe(200)
        expect(ctx.store.connections.get("u1:paper")!.accountId).toBe(paper.acct.id)
        expect(ctx.store.connections.get("u1:live")!.accountId).toBe(live.acct.id)
        const res = await disconnect(request("POST", "/api/alpaca/live/disconnect", "u1", {}), ctx.deps, "live")
        expect(await res.json()).toMatchObject({ disconnected: true, environment: "live", wasLinked: true, providerRevocation: "manual_required" })
        expect(ctx.store.connections.has("u1:live")).toBe(false)
        expect(ctx.store.connections.has("u1:paper")).toBe(true)
        const positions = await getPositions(request("GET", "/api/alpaca/live/positions", "u1"), ctx.deps, "live")
        expect(positions.status).toBe(404)
        expect((await positions.json()).error).toBe("not_linked")
        // Another user's connections are invisible.
        const other = await getAccounts(request("GET", "/api/alpaca/accounts", "u2"), ctx.deps)
        expect(await other.json()).toEqual({ accounts: [], notLinked: ["paper", "live"] })
    })
})

describe("Alpaca accounts and positions", () => {
    it("reads each environment independently and preserves provider decimals", async () => {
        const ctx = setup()
        const paper = await link(ctx, "u1", "paper", "trading", { cash: "100000.123456789", equity: "1e5", buyingPower: 12 })
        const live = await link(ctx, "u1", "live")
        ctx.alpaca.revoked.add(ctx.alpaca.tokenFor(live.acct.id)!)
        const res = await getAccounts(request("GET", "/api/alpaca/accounts", "u1"), ctx.deps)
        expect(res.headers.get("cache-control")).toContain("no-store")
        const body = await res.json()
        expect(body.notLinked).toEqual([])
        const [p, l] = body.accounts
        expect(p).toMatchObject({
            environment: "paper", connectionState: "active", readOnly: false, accountId: paper.acct.id,
            cash: "100000.123456789", equity: null, buyingPower: null, currency: "USD", status: "ACTIVE",
            noShorting: true, canPlaceOrders: true, failure: null,
        })
        expect(l).toMatchObject({
            environment: "live", connectionState: "reconnect_required", readOnly: true, accountId: live.acct.id,
            cash: null, equity: null, buyingPower: null, canPlaceOrders: false, failure: { code: "unauthorized" },
        })
        expect(ctx.store.connections.get("u1:live")!.status).toBe("reconnect_required")
        expect(ctx.store.connections.get("u1:paper")!.status).toBe("active")
    })

    it("reports a provider outage as unavailable without inventing figures", async () => {
        const ctx = setup()
        await link(ctx, "u1", "paper")
        const deps = makeDeps(ctx.store, ctx.alpaca, { fetch: async () => { throw new TypeError("fetch failed") } })
        const body = await (await getAccounts(request("GET", "/api/alpaca/accounts", "u1"), deps)).json()
        expect(body.accounts[0]).toMatchObject({ connectionState: "unavailable", cash: null, equity: null, failure: { code: "provider_unavailable" } })
        expect(body.notLinked).toEqual(["live"])
        expect(ctx.store.connections.get("u1:paper")!.status).toBe("active")
    })

    it("does not mark a newer connection stale from an older connection's failure", async () => {
        const ctx = setup()
        const first = await link(ctx, "u1", "paper", "trading", { id: "same-account" })
        const firstToken = ctx.alpaca.tokenFor("same-account")!
        // A slow read for the first connection is still in flight while the user reconnects.
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        const slow = makeDeps(ctx.store, ctx.alpaca, {
            fetch: async (url, init) => { await gate; return new Response("{}", { status: 401 }) },
        })
        const pending = getAccounts(request("GET", "/api/alpaca/accounts", "u1"), slow)
        await new Promise((r) => setTimeout(r, 0))
        const second = await link(ctx, "u1", "paper", "trading", { id: "same-account" })
        release()
        await pending
        expect(second.attemptId).not.toBe(first.attemptId)
        const conn = ctx.store.connections.get("u1:paper")!
        expect(conn.attemptId).toBe(second.attemptId)
        expect(conn.status).toBe("active")
        expect(firstToken).toBeTruthy()
    })

    it("returns positions with provider strings and flags revoked tokens", async () => {
        const ctx = setup()
        const live = await link(ctx, "u1", "live", "", {
            positions: [
                { symbol: "AAPL", qty: "3.25", qty_available: "3.25", market_value: "612.4050", side: "long", asset_class: "us_equity" },
                { symbol: "MSFT", qty: 7, market_value: "NaN", side: "long" },
            ],
        })
        const res = await getPositions(request("GET", "/api/alpaca/live/positions", "u1"), ctx.deps, "live")
        expect(await res.json()).toEqual({
            environment: "live", accountId: live.acct.id, positions: [
                { symbol: "AAPL", quantity: "3.25", quantityAvailable: "3.25", marketValue: "612.4050", side: "long", assetClass: "us_equity" },
                { symbol: "MSFT", quantity: null, quantityAvailable: null, marketValue: null, side: "long", assetClass: null },
            ],
        })
        ctx.alpaca.revoked.add(ctx.alpaca.tokenFor(live.acct.id)!)
        const revoked = await getPositions(request("GET", "/api/alpaca/live/positions", "u1"), ctx.deps, "live")
        expect(revoked.status).toBe(409)
        expect((await revoked.json()).error).toBe("reconnect_required")
    })

    it("never forwards provider error text", async () => {
        const ctx = setup()
        await link(ctx, "u1", "paper")
        const deps = makeDeps(ctx.store, ctx.alpaca, { fetch: async () => Response.json({ message: "SECRET internal detail" }, { status: 500 }) })
        const res = await getPositions(request("GET", "/api/alpaca/paper/positions", "u1"), deps, "paper")
        expect(res.status).toBe(502)
        expect(await res.text()).not.toContain("SECRET")
    })
})

describe("read-only live safety", () => {
    it("refuses any non-GET to the live origin before calling fetch", async () => {
        let called = false
        const fetchSpy = async () => { called = true; return new Response("{}") }
        await expect(alpacaRequest(fetchSpy, "live", "POST", "/v2/orders", "tok", { symbol: "AAPL" })).rejects.toBeInstanceOf(AlpacaLiveWriteForbidden)
        expect(called).toBe(false)
    })

    it("refuses paths that could leave the fixed origin", async () => {
        const fetchSpy = async () => new Response("{}")
        for (const path of ["//evil.example/v2/account", "/v2/../oauth/token", "https://evil.example/v2/x", "/v1/account", "/v2/a b"]) {
            await expect(alpacaRequest(fetchSpy, "paper", "GET", path, "tok")).rejects.toThrow()
        }
    })

    it("ships paper routes without live routes", () => {
        const api = fileURLToPath(new URL("../../app/api/alpaca/", import.meta.url))
        expect(existsSync(`${api}paper/orders/route.ts`)).toBe(true)
        expect(existsSync(`${api}live/orders`)).toBe(false)
        expect(existsSync(`${api}live/positions/route.ts`)).toBe(false)
        expect(existsSync(`${api}live/disconnect/route.ts`)).toBe(false)
    })

    it("live flows only ever issue GET requests", async () => {
        const ctx = setup()
        const live = await link(ctx, "u1", "live")
        await getAccounts(request("GET", "/api/alpaca/accounts", "u1"), ctx.deps)
        await getPositions(request("GET", "/api/alpaca/live/positions", "u1"), ctx.deps, "live")
        const liveCalls = ctx.alpaca.calls.filter((c) => c.url.startsWith("https://api.alpaca.markets/v2"))
        expect(liveCalls.length).toBeGreaterThan(0)
        expect(liveCalls.every((c) => c.method === "GET" && c.redirect === "error")).toBe(true)
        expect(live.status).toBe(200)
    })
})

describe("crypto and decimals", () => {
    it("binds ciphertext to its purpose", () => {
        const key = TEST_CONFIG.encryptionKey
        const c = encryptSecret(key, tokenPurpose("u1", "paper"), "tok")
        expect(decryptSecret(key, tokenPurpose("u1", "paper"), c)).toBe("tok")
        expect(decryptSecret(key, tokenPurpose("u2", "paper"), c)).toBeNull()
        expect(decryptSecret(key, tokenPurpose("u1", "live"), c)).toBeNull()
        expect(decryptSecret(Buffer.alloc(32, 9), tokenPurpose("u1", "paper"), c)).toBeNull()
        expect(decryptSecret(key, tokenPurpose("u1", "paper"), `${c}x`)).toBeNull()
    })

    it("accepts only plain decimal strings", () => {
        expect(decimalString("0")).toBe("0")
        expect(decimalString("-12.3400")).toBe("-12.3400")
        for (const bad of [12, "1e5", "NaN", "", " 1", "1.", ".5", null, undefined]) expect(decimalString(bad)).toBeNull()
    })
})
