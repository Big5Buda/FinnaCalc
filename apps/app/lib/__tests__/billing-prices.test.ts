import { beforeEach, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ retrieve: vi.fn() }))
vi.mock("../stripe", async (original) => ({
    ...await original<typeof import("../stripe")>(),
    isStripeConfigured: true,
    priceId: (tier: string, interval: string) => tier === "trader" ? null : `price_${tier}_${interval}`,
    getStripe: () => ({ prices: { retrieve: m.retrieve } }),
}))
import { loadPlanPrices, resetPlanPriceCache } from "../billing-prices"

const price = (id: string, extra: Record<string, unknown> = {}) => ({
    id, active: true, type: "recurring", billing_scheme: "per_unit", currency: "usd",
    unit_amount: 999, recurring: { interval: id.endsWith("annual") ? "year" : "month", interval_count: 1 }, ...extra,
})

beforeEach(() => {
    vi.resetAllMocks()
    resetPlanPriceCache()
})

it("publishes only exact, active, matching-interval prices and never invents a missing one", async () => {
    m.retrieve.mockImplementation(async (id: string) => {
        if (id === "price_plus_annual") return price(id, { recurring: { interval: "month", interval_count: 1 } })
        if (id === "price_pro_monthly") return price(id, { unit_amount: 1700 })
        if (id === "price_pro_annual") return price(id, { active: false })
        return price(id)
    })
    expect(await loadPlanPrices()).toEqual([
        { tier: "plus", interval: "monthly", unitAmount: 999, currency: "usd" },
        { tier: "pro", interval: "monthly", unitAmount: 1700, currency: "usd" },
    ])
})

it("drops unreadable prices and does not cache a partial read", async () => {
    m.retrieve.mockRejectedValueOnce(new Error("timeout")).mockImplementation(async (id: string) => price(id))
    expect((await loadPlanPrices()).length).toBe(3)
    expect((await loadPlanPrices()).length).toBe(4)
})
