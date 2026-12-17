import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const calls: string[] = []
const m = vi.hoisted(() => ({
    user: vi.fn(), apple: vi.fn(), entitlement: vi.fn(), record: vi.fn(), findByCustomer: vi.fn(),
    reserve: vi.fn(), store: vi.fn(), extend: vi.fn(), release: vi.fn(), billingCustomer: vi.fn(), findByBillingCustomer: vi.fn(),
    customersCreate: vi.fn(), sessionsList: vi.fn(), sessionsExpire: vi.fn(), sessionsCreate: vi.fn(),
    subsList: vi.fn(), subsRetrieve: vi.fn(), portalCreate: vi.fn(), constructEvent: vi.fn(),
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: m.user }))
vi.mock("@/lib/apple-entitlement-store", () => ({ loadActiveAppleGrants: m.apple }))
vi.mock("@/lib/billing-entitlements", async (original) => ({
    ...await original<typeof import("@/lib/billing-entitlements")>(),
    loadEntitlement: m.entitlement, recordEntitlement: m.record, findUserIdByCustomer: m.findByCustomer,
}))
vi.mock("@/lib/billing-customers", () => ({
    reserveCheckout: m.reserve, storeBillingCustomer: m.store, extendCheckout: m.extend, releaseCheckout: m.release,
    loadBillingCustomerId: m.billingCustomer, findUserIdByBillingCustomer: m.findByBillingCustomer,
}))
vi.mock("@/lib/stripe", async (original) => {
    const actual = await original<typeof import("@/lib/stripe")>()
    const prices: Record<string, string> = {
        "plus:monthly": "price_plus_m", "plus:annual": "price_plus_y", "trader:monthly": "price_trader_m",
        "trader:annual": "price_trader_y", "pro:monthly": "price_pro_m", "pro:annual": "price_pro_y",
    }
    const track = <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
        ((...args: Parameters<T>) => { calls.push(name); return fn(...args) }) as T
    return {
        ...actual,
        isStripeConfigured: true,
        getWebhookSecret: () => "whsec_test",
        priceId: (tier: string, interval: string) => prices[`${tier}:${interval}`] ?? null,
        tierForPriceId: (id: string | null) => id ? (Object.entries(prices).find(([, v]) => v === id)?.[0].split(":")[0] ?? null) : null,
        intervalForPriceId: (id: string | null) => id ? (Object.entries(prices).find(([, v]) => v === id)?.[0].split(":")[1] ?? null) : null,
        getStripe: () => ({
            customers: { create: track("customers.create", m.customersCreate) },
            checkout: { sessions: {
                list: track("sessions.list", m.sessionsList), expire: track("sessions.expire", m.sessionsExpire),
                create: track("sessions.create", m.sessionsCreate),
            } },
            subscriptions: { list: track("subscriptions.list", m.subsList), retrieve: track("subscriptions.retrieve", m.subsRetrieve) },
            billingPortal: { sessions: { create: track("portal.create", m.portalCreate) } },
            webhooks: { constructEvent: m.constructEvent },
        }),
    }
})

import { POST as checkout } from "../checkout/route"
import { POST as portal } from "../portal/route"
import { POST as webhook } from "../webhook/route"
import { GET as account } from "../account/route"
import { composeBillingAccount } from "@/lib/billing-account"

const USER = "11111111-1111-4111-8111-111111111111"
const future = (days = 10) => Math.floor(Date.now() / 1000) + days * 86400

function post(path: string, body: unknown, raw = false) {
    return new NextRequest(`https://app.finnacalc.com${path}`, {
        method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: raw ? body as string : JSON.stringify(body),
    })
}
function sub(id: string, status: string, price = "price_pro_m", extra: Record<string, unknown> = {}) {
    return { id, status, customer: "cus_1", created: 1, metadata: { app_user_id: USER },
        cancel_at_period_end: false, cancel_at: null,
        items: { data: [{ price: { id: price }, current_period_end: future() }] }, ...extra }
}

beforeEach(() => {
    vi.resetAllMocks()
    calls.length = 0
    m.user.mockResolvedValue(USER)
    m.apple.mockResolvedValue([])
    m.entitlement.mockResolvedValue(null)
    m.record.mockResolvedValue("recorded")
    m.reserve.mockImplementation(async (_u: string, token: string) => ({ token, customerId: "cus_1" }))
    m.store.mockResolvedValue(true)
    m.extend.mockImplementation(async () => { calls.push("lease.extend"); return true })
    m.release.mockResolvedValue(undefined)
    m.billingCustomer.mockResolvedValue(null)
    m.sessionsList.mockResolvedValue({ data: [], has_more: false })
    m.sessionsExpire.mockResolvedValue({})
    m.subsList.mockResolvedValue({ data: [], has_more: false })
    m.sessionsCreate.mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_test_1" })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("checkout overlap protection", () => {
    it("refuses an account with an active App Store plan before touching Stripe", async () => {
        m.apple.mockResolvedValue([{ tier: "plus", productId: "com.finnacalc.plus.monthly", expiresAt: new Date(Date.now() + 1e6).toISOString() }])
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "annual", platform: "ios-browser" }))
        expect(res.status).toBe(409)
        expect((await res.json()).code).toBe("apple_subscription_active")
        expect(calls).toEqual([])
        expect(m.reserve).not.toHaveBeenCalled()
    })

    it("a bank add-on alone is not a plan and does not block", async () => {
        m.apple.mockResolvedValue([{ tier: "bank_addon", productId: "com.finnacalc.bank.extra.monthly" }])
        expect((await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))).status).toBe(200)
    })

    it("fails closed when legacy plans cannot be read", async () => {
        m.apple.mockRejectedValue(new Error("down"))
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "monthly" }))
        expect(res.status).toBe(503)
        expect(calls).toEqual([])
    })

    it("refuses a live Stripe row on file, including past_due", async () => {
        m.entitlement.mockResolvedValue({ status: "past_due", tier: "plus", stripe_customer_id: "cus_1" })
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "monthly" }))
        expect(res.status).toBe(409)
        expect((await res.json()).code).toBe("stripe_subscription_active")
        expect(calls).toEqual([])
    })

    it("a concurrent attempt without the lease creates nothing", async () => {
        m.reserve.mockResolvedValue(null)
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "monthly" }))
        expect(res.status).toBe(409)
        expect((await res.json()).code).toBe("checkout_in_progress")
        expect(calls).toEqual([])
        expect(m.release).not.toHaveBeenCalled()
    })

    it("expires every open session, then lists subscriptions, then re-confirms the lease, then creates", async () => {
        m.sessionsList.mockResolvedValue({ data: [{ id: "cs_old_plus" }, { id: "cs_old_trader" }], has_more: false })
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "annual", platform: "ios-browser" }))
        expect(res.status).toBe(200)
        expect(calls).toEqual(["sessions.list", "sessions.expire", "sessions.expire", "subscriptions.list", "lease.extend", "sessions.create"])
        const [params, options] = m.sessionsCreate.mock.calls[0]
        expect(params.customer).toBe("cus_1")
        expect(params.line_items).toEqual([{ price: "price_pro_y", quantity: 1 }])
        expect(params.client_reference_id).toBe(USER)
        expect(params.success_url).toBe("https://app.finnacalc.com/billing/done?status=success&client=ios-browser")
        expect(params.cancel_url).toBe("https://app.finnacalc.com/billing/done?status=cancel&client=ios-browser")
        expect(params.expires_at).toBeGreaterThan(Date.now() / 1000 + 30 * 60)
        expect(options.idempotencyKey).toMatch(/^finnacalc-checkout-/)
        expect(options.timeout).toBeLessThanOrEqual(10_000)
        expect(m.release).toHaveBeenCalledTimes(1)
    })

    it("an old session that completed while being expired stops the new checkout", async () => {
        m.sessionsList.mockResolvedValue({ data: [{ id: "cs_completing" }], has_more: false })
        m.sessionsExpire.mockRejectedValue(Object.assign(new Error("not open"), { code: "checkout_session_not_open" }))
        const res = await checkout(post("/api/billing/checkout", { tier: "pro", interval: "monthly" }))
        expect(res.status).toBe(409)
        expect(m.sessionsCreate).not.toHaveBeenCalled()
        expect(m.release).toHaveBeenCalledTimes(1)
    })

    it("a subscription that appeared after the sessions closed stops the new checkout", async () => {
        m.subsList.mockResolvedValue({ data: [sub("sub_new", "active")], has_more: false })
        const res = await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))
        expect(res.status).toBe(409)
        expect((await res.json()).code).toBe("stripe_subscription_active")
        expect(m.sessionsCreate).not.toHaveBeenCalled()
    })

    it("truncated lists fail closed", async () => {
        m.sessionsList.mockResolvedValue({ data: [], has_more: true })
        expect((await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))).status).toBe(409)
        m.sessionsList.mockResolvedValue({ data: [], has_more: false })
        m.subsList.mockResolvedValue({ data: [], has_more: true })
        expect((await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))).status).toBe(409)
        expect(m.sessionsCreate).not.toHaveBeenCalled()
    })

    it("a request that outlived its lease never creates a session", async () => {
        m.extend.mockResolvedValue(false)
        const res = await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))
        expect(res.status).toBe(409)
        expect(m.sessionsCreate).not.toHaveBeenCalled()
    })

    it("creates and stores one customer when the account has none", async () => {
        m.reserve.mockImplementation(async (_u: string, token: string) => ({ token, customerId: null }))
        m.customersCreate.mockResolvedValue({ id: "cus_new" })
        expect((await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))).status).toBe(200)
        expect(m.customersCreate.mock.calls[0][0]).toEqual({ metadata: { app_user_id: USER } })
        expect(m.customersCreate.mock.calls[0][1].idempotencyKey).toBe(`finnacalc-customer-${USER}`)
        expect(m.store).toHaveBeenCalledWith(USER, expect.any(String), "cus_new")
        expect(m.sessionsCreate.mock.calls[0][0].customer).toBe("cus_new")
    })

    it("rejects null, array and malformed bodies without throwing", async () => {
        for (const body of ["null", "[]", "{", "\"pro\""]) {
            expect((await checkout(post("/api/billing/checkout", body, true))).status).toBe(400)
        }
    })

    it("never returns Stripe or storage error text", async () => {
        m.sessionsCreate.mockRejectedValue(new Error("sk_live_SECRET cus_1 internal"))
        const res = await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))
        expect(res.status).toBe(500)
        expect(JSON.stringify(await res.json())).not.toContain("SECRET")
        m.reserve.mockRejectedValue(Object.assign(new Error("relation billing_customers does not exist"), { storeCode: "42P01" }))
        const missing = await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly" }))
        expect(missing.status).toBe(503)
        expect(JSON.stringify(await missing.json())).not.toContain("relation")
    })

    it("keeps the web and older iOS return URLs unchanged", async () => {
        await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly", platform: "web" }))
        expect(m.sessionsCreate.mock.calls[0][0].success_url).toBe("https://app.finnacalc.com/billing/done?status=success")
        await checkout(post("/api/billing/checkout", { tier: "plus", interval: "monthly", platform: "ios" }))
        expect(m.sessionsCreate.mock.calls[1][0].success_url).toBe("https://app.finnacalc.com/billing/done?status=success&client=ios")
    })
})

describe("portal", () => {
    it("serves canceled customers through the stored customer and returns to the browser page", async () => {
        m.billingCustomer.mockResolvedValue("cus_old")
        m.portalCreate.mockResolvedValue({ url: "https://billing.stripe.com/p/session/x" })
        const res = await portal(post("/api/billing/portal", { platform: "ios-browser" }))
        expect(res.status).toBe(200)
        expect(m.portalCreate.mock.calls[0][0]).toEqual({ customer: "cus_old",
            return_url: "https://app.finnacalc.com/billing/done?status=portal&client=ios-browser" })
    })
    it("accepts the web's empty body", async () => {
        m.entitlement.mockResolvedValue({ stripe_customer_id: "cus_1" })
        m.portalCreate.mockResolvedValue({ url: "https://billing.stripe.com/p/session/y" })
        const req = new NextRequest("https://app.finnacalc.com/api/billing/portal", { method: "POST", headers: { authorization: "Bearer t" } })
        expect((await portal(req)).status).toBe(200)
        expect(m.portalCreate.mock.calls[0][0].return_url).toBe("https://app.finnacalc.com/billing/done?status=portal")
    })
})

describe("webhook applies Stripe's current state", () => {
    function event(type: string, object: unknown) {
        m.constructEvent.mockReturnValue({ type, data: { object } })
        return new NextRequest("https://app.finnacalc.com/api/billing/webhook", {
            method: "POST", headers: { "stripe-signature": "sig" }, body: "{}",
        })
    }

    it("a late `updated` carrying active is applied as Stripe's current canceled state, with its read time", async () => {
        m.subsRetrieve.mockResolvedValue(sub("sub_1", "canceled"))
        const before = Date.now()
        const res = await webhook(event("customer.subscription.updated", sub("sub_1", "active")))
        expect(res.status).toBe(200)
        const [row, observedAt] = m.record.mock.calls[0]
        expect(row).toMatchObject({ stripe_subscription_id: "sub_1", status: "canceled" })
        expect(observedAt.getTime()).toBeGreaterThanOrEqual(before)
        // The retrieve happens after the observation time is taken.
        expect(m.subsRetrieve).toHaveBeenCalledWith("sub_1", {}, expect.objectContaining({ timeout: 8000 }))
    })

    it("a subscription Stripe no longer has is recorded as canceled", async () => {
        m.subsRetrieve.mockRejectedValue(Object.assign(new Error("missing"), { code: "resource_missing" }))
        await webhook(event("customer.subscription.deleted", sub("sub_gone", "active")))
        expect(m.record.mock.calls[0][0]).toMatchObject({ stripe_subscription_id: "sub_gone", status: "canceled" })
    })

    it("storage failure makes Stripe retry", async () => {
        m.subsRetrieve.mockResolvedValue(sub("sub_1", "active"))
        m.record.mockRejectedValue(Object.assign(new Error("function missing"), { storeCode: "42883" }))
        expect((await webhook(event("customer.subscription.updated", sub("sub_1", "active")))).status).toBe(500)
    })

    it("checkout completion records the retrieved subscription for its account", async () => {
        m.subsRetrieve.mockResolvedValue(sub("sub_2", "active", "price_plus_y"))
        await webhook(event("checkout.session.completed", { client_reference_id: USER, subscription: "sub_2" }))
        expect(m.record).toHaveBeenCalledWith(expect.objectContaining({ user_id: USER, tier: "plus", billing_interval: "annual", status: "active" }), expect.any(Date))
    })

    it("refuses to attribute when the checkout and subscription owners disagree", async () => {
        m.subsRetrieve.mockResolvedValue(sub("sub_3", "active"))
        await webhook(event("checkout.session.completed", { client_reference_id: "22222222-2222-4222-8222-222222222222", subscription: "sub_3" }))
        expect(m.record).not.toHaveBeenCalled()
    })
})

describe("account read", () => {
    const stripeNone = { row: null, renews: null, customerId: null }
    const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

    it("keeps a legacy App Store plan, its add-ons and manage link, and blocks checkout", () => {
        const a = composeBillingAccount([
            { tier: "plus", productId: "com.finnacalc.plus.annual", expiresAt: iso(1e7) } as never,
            { tier: "bank_addon", productId: "com.finnacalc.bank.extra.monthly", expiresAt: iso(1e7) } as never,
        ], stripeNone, true)
        expect(a).toMatchObject({ active: true, tier: "plus", interval: "annual", provider: "apple", renews: null,
            checkoutBlockedReason: "apple_subscription_active",
            apple: { active: true, bankAddOns: 1, manageURL: "https://apps.apple.com/account/subscriptions" } })
    })

    it("an expired Apple grant or Stripe period grants nothing", () => {
        const a = composeBillingAccount([{ tier: "pro", productId: "com.finnacalc.pro.monthly", expiresAt: iso(-1000) } as never],
            { row: { tier: "pro", status: "active", current_period_end: iso(-1000) } as never, renews: true, customerId: "cus_1" }, true)
        expect(a).toMatchObject({ active: false, tier: null, provider: null, renews: null })
        expect(a.stripe.canManage).toBe(true)
    })

    it("reports Stripe renewal and the higher tier across providers", () => {
        const a = composeBillingAccount([{ tier: "plus", productId: "com.finnacalc.plus.monthly", expiresAt: iso(1e7) } as never],
            { row: { tier: "pro", status: "active", billing_interval: "monthly", current_period_end: iso(1e7) } as never, renews: false, customerId: "cus_1" }, true)
        expect(a).toMatchObject({ tier: "pro", provider: "stripe", renews: false, checkoutBlockedReason: "apple_subscription_active" })
    })

    it("answers 503, not free, when a store cannot be read", async () => {
        m.apple.mockRejectedValue(new Error("down"))
        const res = await account(new NextRequest("https://app.finnacalc.com/api/billing/account", { headers: { authorization: "Bearer t" } }))
        expect(res.status).toBe(503)
        expect(res.headers.get("cache-control")).toContain("no-store")
    })

    it("repairs a late webhook from the customer's current Stripe subscriptions", async () => {
        m.billingCustomer.mockResolvedValue("cus_1")
        m.subsList.mockResolvedValue({ data: [sub("sub_9", "active", "price_trader_m", { cancel_at_period_end: true })], has_more: false })
        const res = await account(new NextRequest("https://app.finnacalc.com/api/billing/account", { headers: { authorization: "Bearer t" } }))
        const body = await res.json()
        expect(body).toMatchObject({ active: true, tier: "trader", provider: "stripe", renews: false,
            checkoutBlockedReason: "stripe_subscription_active" })
        expect(m.record).toHaveBeenCalledWith(expect.objectContaining({ stripe_subscription_id: "sub_9", tier: "trader" }), expect.any(Date))
    })

    it("when a newer observation won the write, answers with what is on file, not this read", async () => {
        m.billingCustomer.mockResolvedValue("cus_1")
        m.subsList.mockResolvedValue({ data: [sub("sub_9", "active", "price_trader_m")], has_more: false })
        m.record.mockResolvedValue("stale")
        m.entitlement.mockResolvedValueOnce(null).mockResolvedValue({ stripe_subscription_id: "sub_9", status: "canceled",
            tier: "trader", current_period_end: new Date(Date.now() + 1e7).toISOString(), stripe_customer_id: "cus_1" })
        const res = await account(new NextRequest("https://app.finnacalc.com/api/billing/account", { headers: { authorization: "Bearer t" } }))
        expect(await res.json()).toMatchObject({ active: false, tier: null, renews: null })
    })
})
