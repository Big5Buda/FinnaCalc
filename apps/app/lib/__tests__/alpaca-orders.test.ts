import { describe, expect, it } from "vitest"
import { connectCallback, finishConnect, startConnect } from "../alpaca/connect"
import { disconnect } from "../alpaca/accounts"
import { getPaperOrder, listPaperOrders, placePaperOrder } from "../alpaca/orders"
import { FakeAlpaca, MemoryAlpacaStore, makeDeps, request } from "./alpaca-fakes"

async function linkedPaper(account: Record<string, unknown> = {}) {
    const store = new MemoryAlpacaStore()
    const alpaca = new FakeAlpaca()
    const deps = makeDeps(store, alpaca)
    const start = await (await startConnect(request("POST", "/s", "u1", { environment: "paper" }), deps)).json()
    const acct = alpaca.grant("paper", "paper-code", "trading", account as any)
    const state = new URL(start.authorizationUrl).searchParams.get("state")!
    await connectCallback(request("GET", `/cb?code=paper-code&state=${state}`, null), deps)
    const f = await finishConnect(request("POST", "/f", "u1", { attemptId: start.attemptId }), deps)
    expect(f.status).toBe(200)
    alpaca.calls = []
    return { store, alpaca, deps, acct }
}

type Ctx = Awaited<ReturnType<typeof linkedPaper>>

function order(ctx: Ctx, overrides: Record<string, unknown> = {}) {
    return { accountId: ctx.acct.id, symbol: "AAPL", side: "buy", quantity: "2", clientOrderId: "fc-0001-abcd", ...overrides }
}

async function place(ctx: Ctx, body: unknown, user = "u1") {
    const res = await placePaperOrder(request("POST", "/api/alpaca/paper/orders", user, body), ctx.deps)
    return { status: res.status, body: await res.json() }
}

const posts = (ctx: Ctx) => ctx.alpaca.calls.filter((c) => c.method === "POST")

describe("paper order validation", () => {
    it("places a whole-share market DAY order and returns the provider status", async () => {
        const ctx = await linkedPaper()
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(201)
        expect(r.body).toMatchObject({
            environment: "paper", accountId: ctx.acct.id, replayed: false,
            order: { clientOrderId: "fc-0001-abcd", symbol: "AAPL", side: "buy", type: "market", timeInForce: "day", quantity: "2", status: "accepted", filledQuantity: "0", filledAveragePrice: null },
        })
        expect(posts(ctx)).toHaveLength(1)
        expect(posts(ctx)[0].url).toBe("https://paper-api.alpaca.markets/v2/orders")
        expect(JSON.parse(posts(ctx)[0].body!)).toEqual({ symbol: "AAPL", qty: "2", side: "buy", type: "market", time_in_force: "day", client_order_id: "fc-0001-abcd" })
        expect(ctx.store.orders.get(`${ctx.acct.id}:fc-0001-abcd`)!.state).toBe("submitted")
    })

    it("rejects malformed orders before any provider call", async () => {
        const ctx = await linkedPaper()
        const cases: Array<[Record<string, unknown>, string]> = [
            [{ quantity: "1.5" }, "quantity"], [{ quantity: "0" }, "quantity"], [{ quantity: 2 }, "quantity"],
            [{ quantity: "-1" }, "quantity"], [{ side: "short" }, "side"], [{ symbol: "BTC/USD" }, "symbol"],
            [{ type: "stop" }, "type"], [{ type: "limit" }, "limitPrice"], [{ timeInForce: "gtc" }, "timeInForce"], [{ environment: "live" }, "environment"],
            [{ clientOrderId: "short" }, "clientOrderId"], [{ notional: "100" }, "notional"], [{ accountId: "" }, "accountId"],
        ]
        for (const [override, field] of cases) {
            const r = await place(ctx, order(ctx, override))
            expect(r.status, JSON.stringify(override)).toBe(400)
            expect(r.body.field).toBe(field)
        }
        expect(ctx.alpaca.calls).toHaveLength(0)
    })

    it("requires the confirmed account to be the linked paper account", async () => {
        const ctx = await linkedPaper()
        const r = await place(ctx, order(ctx, { accountId: "someone-else" }))
        expect(r.status).toBe(409)
        expect(r.body.error).toBe("account_mismatch")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("refuses unlisted, inactive and unknown assets", async () => {
        const ctx = await linkedPaper()
        expect((await place(ctx, order(ctx, { symbol: "GRAYX", clientOrderId: "fc-otc-0001" }))).body.error).toBe("asset_not_supported")
        expect((await place(ctx, order(ctx, { symbol: "DEAD", clientOrderId: "fc-dead-0001" }))).body.error).toBe("asset_not_supported")
        expect((await place(ctx, order(ctx, { symbol: "ZZZZ", clientOrderId: "fc-none-0001" }))).body.error).toBe("asset_not_found")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("refuses orders when the account cannot trade", async () => {
        const ctx = await linkedPaper({ tradingBlocked: true })
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(422)
        expect(r.body.error).toBe("account_not_tradable")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("never sells more than the available long position", async () => {
        const ctx = await linkedPaper({ positions: [{ symbol: "AAPL", qty: "5", qty_available: "3", side: "long", market_value: "1000" }] })
        expect((await place(ctx, order(ctx, { side: "sell", quantity: "4", clientOrderId: "fc-sell-0001" }))).body.error).toBe("insufficient_position")
        expect((await place(ctx, order(ctx, { side: "sell", symbol: "SPY", quantity: "1", clientOrderId: "fc-sell-0002" }))).body.error).toBe("insufficient_position")
        expect(posts(ctx)).toHaveLength(0)
        const ok = await place(ctx, order(ctx, { side: "sell", quantity: "3", clientOrderId: "fc-sell-0003" }))
        expect(ok.status).toBe(201)
    })

    it("refuses sells unless the paper account is broker-side long-only", async () => {
        const ctx = await linkedPaper({ noShorting: false, positions: [{ symbol: "AAPL", qty: "5", qty_available: "5", side: "long" }] })
        const r = await place(ctx, order(ctx, { side: "sell", quantity: "1" }))
        expect(r.status).toBe(422)
        expect(r.body.error).toBe("shorting_not_disabled")
        expect(posts(ctx)).toHaveLength(0)
        // Buys don't depend on the shorting setting.
        expect((await place(ctx, order(ctx, { clientOrderId: "fc-buy-0009" }))).status).toBe(201)
    })

    it("refuses to sell against a short position", async () => {
        const ctx = await linkedPaper({ positions: [{ symbol: "AAPL", qty: "-5", qty_available: "-5", side: "short" }] })
        expect((await place(ctx, order(ctx, { side: "sell", quantity: "1" }))).body.error).toBe("insufficient_position")
    })
})

describe("owner Paper dollar orders", () => {
    it("blocks dollar sizing outside the owner preview and rejects ambiguous amounts", async () => {
        const ctx = await linkedPaper()
        const dollar = order(ctx, { quantity: undefined, notional: "20.01" })
        expect((await place(ctx, dollar)).body.error).toBe("dollar_orders_unavailable")
        ctx.deps.paperTestOwner = "u1"
        for (const notional of ["0.99", "1.001", "1e3", "-10.00", "10000000.00"]) {
            expect((await place(ctx, { ...dollar, notional })).body.field).toBe("notional")
        }
        expect((await place(ctx, { ...dollar, quantity: "2" })).body.field).toBe("notional")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("records and reconciles the exact reviewed dollar amount without sending a share quantity", async () => {
        const ctx = await linkedPaper()
        ctx.deps.paperTestOwner = "u1"
        ctx.alpaca.postMode = "network_after_landing"
        const dollar = order(ctx, { quantity: undefined, notional: "20.01" })
        await place(ctx, dollar)
        const lookup = await getPaperOrder(request("GET", "/lookup", "u1"), ctx.deps, dollar.clientOrderId)
        expect(await lookup.json()).toMatchObject({ state: "submitted", order: { notional: "20.01" } })
        expect((await place(ctx, dollar)).status).toBe(200)
        expect((await place(ctx, order(ctx, { quantity: "20" }))).status).toBe(409)
        expect(posts(ctx)).toHaveLength(1)
        const posted = JSON.parse(posts(ctx)[0].body!)
        expect(posted.notional).toBe("20.01")
        expect(posted).not.toHaveProperty("qty")
    })

    it("validates dollar asset eligibility and available long value before selling", async () => {
        const ctx = await linkedPaper({ positions: [{ symbol: "AAPL", qty: "5", qty_available: "1.25", side: "long", current_price: "8.008" }] })
        ctx.deps.paperTestOwner = "u1"
        const sell = { side: "sell", quantity: undefined, notional: "10.01" }
        expect((await place(ctx, order(ctx, { ...sell, symbol: "SPY" }))).body.error).toBe("dollar_orders_unavailable")
        expect((await place(ctx, order(ctx, { ...sell, notional: "10.02" }))).body.error).toBe("insufficient_position")
        expect(posts(ctx)).toHaveLength(0)
        expect((await place(ctx, order(ctx, sell))).status).toBe(201)
        expect(posts(ctx)).toHaveLength(1)
    })
})

describe("owner Paper limit orders", () => {
    it("only accepts whole-share limit orders with a valid tick size in the owner preview", async () => {
        const ctx = await linkedPaper()
        expect((await place(ctx, order(ctx, { type: "limit", limitPrice: "201.25" }))).body.error).toBe("limit_orders_unavailable")
        ctx.deps.paperTestOwner = "u1"
        for (const limitPrice of ["0", "-0.01", "201.001", "0.00001", "1e2", "1.00\n"]) {
            expect((await place(ctx, order(ctx, { type: "limit", limitPrice }))).body.field).toBe("limitPrice")
        }
        expect((await place(ctx, order(ctx, { type: "limit", limitPrice: "1", quantity: undefined, notional: "20.00" }))).body.field).toBe("notional")
        expect((await place(ctx, order(ctx, { limitPrice: "1" }))).body.field).toBe("limitPrice")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("reconciles an ambiguous limit submission without posting twice or accepting a different price", async () => {
        const ctx = await linkedPaper()
        ctx.deps.paperTestOwner = "u1"
        ctx.alpaca.postMode = "network_after_landing"
        const limit = order(ctx, { type: "limit", limitPrice: "201.25" })
        await place(ctx, limit)
        const lookup = await getPaperOrder(request("GET", "/lookup", "u1"), ctx.deps, limit.clientOrderId)
        expect(await lookup.json()).toMatchObject({ state: "submitted", order: { type: "limit", limitPrice: "201.25" } })
        expect((await place(ctx, limit)).status).toBe(200)
        expect((await place(ctx, { ...limit, limitPrice: "201.26" })).status).toBe(409)
        expect(posts(ctx)).toHaveLength(1)
        expect(JSON.parse(posts(ctx)[0].body!)).toMatchObject({ type: "limit", limit_price: "201.25", qty: "2", time_in_force: "day" })
    })
})

describe("paper order idempotency and ambiguity", () => {
    it("a duplicate retry never places twice", async () => {
        const ctx = await linkedPaper()
        const first = await place(ctx, order(ctx))
        const second = await place(ctx, order(ctx))
        expect(first.status).toBe(201)
        expect(second.status).toBe(200)
        expect(second.body.replayed).toBe(true)
        expect(second.body.order.id).toBe(first.body.order.id)
        expect(posts(ctx)).toHaveLength(1)
        expect(ctx.acct.orders).toHaveLength(1)
    })

    it("concurrent identical requests place one order", async () => {
        const ctx = await linkedPaper()
        const results = await Promise.all([place(ctx, order(ctx)), place(ctx, order(ctx)), place(ctx, order(ctx))])
        expect(posts(ctx)).toHaveLength(1)
        expect(ctx.acct.orders).toHaveLength(1)
        expect(results.filter((r) => r.status === 201)).toHaveLength(1)
        // Losers either saw the placed order or were told to check status; none placed another.
        expect(results.every((r) => [200, 201, 202].includes(r.status))).toBe(true)
    })

    it("the same clientOrderId with a different payload is a conflict, not a success", async () => {
        const ctx = await linkedPaper()
        await place(ctx, order(ctx))
        const r = await place(ctx, order(ctx, { quantity: "3" }))
        expect(r.status).toBe(409)
        expect(r.body.error).toBe("client_order_id_conflict")
        expect(posts(ctx)).toHaveLength(1)
    })

    it("an order already at Alpaca under the id with other terms is a conflict", async () => {
        const ctx = await linkedPaper()
        ctx.acct.orders.push({ id: "ord_foreign", client_order_id: "fc-0001-abcd", symbol: "AAPL", side: "buy", type: "market", time_in_force: "day", qty: "50", status: "new" })
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(409)
        expect(r.body.error).toBe("client_order_id_conflict")
        expect(ctx.acct.orders).toHaveLength(1)
        expect(ctx.store.orders.get(`${ctx.acct.id}:fc-0001-abcd`)!.state).toBe("conflict")
    })

    it("a network failure after the order landed is resolved by lookup", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "network_after_landing"
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(201)
        expect(r.body.order.status).toBe("accepted")
        expect(ctx.acct.orders).toHaveLength(1)
        expect(ctx.alpaca.calls.some((c) => c.url.includes("orders:by_client_order_id"))).toBe(true)
    })

    it("a 500 after the order landed is resolved by lookup", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "status_500_after_landing"
        expect((await place(ctx, order(ctx))).status).toBe(201)
    })

    it("an unconfirmed order stays unknown and is never resubmitted", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "network_before_landing"
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(202)
        expect(r.body).toMatchObject({ error: "order_status_unknown", state: "unknown", retryable: true, clientOrderId: "fc-0001-abcd" })
        // Retrying, even much later, only looks the order up.
        ctx.store.clock += 60 * 60_000
        const retry = await place(ctx, order(ctx))
        expect(retry.status).toBe(202)
        expect(posts(ctx)).toHaveLength(1)
        const status = await getPaperOrder(request("GET", "/x", "u1"), ctx.deps, "fc-0001-abcd")
        expect(await status.json()).toMatchObject({ state: "unknown", order: null })
        expect(ctx.store.orders.get(`${ctx.acct.id}:fc-0001-abcd`)!.state).toBe("submitting")
    })

    it("a later lookup that finds the order settles an unknown one", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "network_after_landing"
        ctx.alpaca.lookupMode = "network"
        expect((await place(ctx, order(ctx))).status).toBe(202)
        ctx.alpaca.lookupMode = "normal"
        const retry = await place(ctx, order(ctx))
        expect(retry.status).toBe(200)
        expect(retry.body.replayed).toBe(true)
        expect(posts(ctx)).toHaveLength(1)
        const status = await getPaperOrder(request("GET", "/x", "u1"), ctx.deps, "fc-0001-abcd")
        expect(await status.json()).toMatchObject({ state: "submitted", order: { status: "accepted" } })
    })

    it("a provider rejection is confirmed by lookup and reported, never retried", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "reject_403"
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(422)
        expect(r.body).toMatchObject({ error: "order_rejected", state: "rejected", reason: "provider_403" })
        expect(JSON.stringify(r.body)).not.toContain("buying power")
        const retry = await place(ctx, order(ctx))
        expect(retry.status).toBe(422)
        expect(posts(ctx)).toHaveLength(1)
    })

    it("a connection change before submission places nothing", async () => {
        const ctx = await linkedPaper()
        const deps = makeDeps(ctx.store, ctx.alpaca, {
            fetch: async (url, init) => {
                if (url.includes("/v2/assets/")) await disconnect(request("POST", "/d", "u1", {}), ctx.deps, "paper")
                return ctx.alpaca.fetch(url, init)
            },
        })
        const res = await placePaperOrder(request("POST", "/api/alpaca/paper/orders", "u1", order(ctx)), deps)
        expect(res.status).toBe(409)
        expect((await res.json()).error).toBe("connection_changed")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("a conflicting payload is refused even when Alpaca can't be reached", async () => {
        const ctx = await linkedPaper()
        await place(ctx, order(ctx))
        ctx.alpaca.lookupMode = "network"
        const r = await place(ctx, order(ctx, { side: "sell" }))
        expect(r.status).toBe(409)
        expect(r.body.error).toBe("client_order_id_conflict")
        expect(posts(ctx)).toHaveLength(1)
    })

    it("reconciling a known id against an order with other terms is a conflict", async () => {
        const ctx = await linkedPaper()
        ctx.alpaca.postMode = "network_before_landing"
        expect((await place(ctx, order(ctx))).status).toBe(202)
        ctx.acct.orders.push({ id: "ord_other", client_order_id: "fc-0001-abcd", symbol: "SPY", side: "buy", type: "market", time_in_force: "day", qty: "2", status: "new" })
        const retry = await place(ctx, order(ctx))
        expect(retry.status).toBe(409)
        expect(retry.body.error).toBe("client_order_id_conflict")
        expect(ctx.store.orders.get(`${ctx.acct.id}:fc-0001-abcd`)!.state).toBe("conflict")
    })

    it("a reconnect between claim and POST places nothing", async () => {
        const ctx = await linkedPaper()
        const claim = ctx.store.claimPaperOrder.bind(ctx.store)
        ctx.store.claimPaperOrder = async (input) => {
            const result = await claim(input)
            const c = ctx.store.connections.get("u1:paper")!
            c.attemptId = "00000000-0000-4000-8000-000000000000"
            return result
        }
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(409)
        expect(r.body.error).toBe("connection_changed")
        expect(posts(ctx)).toHaveLength(0)
    })

    it("order lookups are scoped to the user", async () => {
        const ctx = await linkedPaper()
        await place(ctx, order(ctx))
        const mine = await getPaperOrder(request("GET", "/x", "u1"), ctx.deps, "fc-0001-abcd")
        expect(mine.status).toBe(200)
        const theirs = await getPaperOrder(request("GET", "/x", "u2"), ctx.deps, "fc-0001-abcd")
        expect(theirs.status).toBe(404)
        expect((await placePaperOrder(request("POST", "/x", "u2", order(ctx)), ctx.deps)).status).toBe(404)
        expect((await getPaperOrder(request("GET", "/x", "u1"), ctx.deps, "fc-never-placed")).status).toBe(404)
    })

    it("lists paper orders with provider statuses", async () => {
        const ctx = await linkedPaper()
        await place(ctx, order(ctx))
        const res = await listPaperOrders(request("GET", "/api/alpaca/paper/orders", "u1"), ctx.deps)
        const body = await res.json()
        expect(body.orders).toHaveLength(1)
        expect(body.orders[0]).toMatchObject({ clientOrderId: "fc-0001-abcd", status: "accepted", quantity: "2" })
    })

    it("requires a verified user and a paper link", async () => {
        const ctx = await linkedPaper()
        expect((await place(ctx, order(ctx), null as unknown as string)).status).toBe(401)
        await disconnect(request("POST", "/d", "u1", {}), ctx.deps, "paper")
        const r = await place(ctx, order(ctx))
        expect(r.status).toBe(404)
        expect(r.body.error).toBe("not_linked")
    })
})
