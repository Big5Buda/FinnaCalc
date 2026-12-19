import { BILLING_INTERVALS, PLAN_TIERS, getStripe, isStripeConfigured, priceId, type BillingInterval, type PlanTier } from "./stripe"

export interface PlanPrice {
    tier: PlanTier
    interval: BillingInterval
    /** Stripe's unit_amount: integer minor units of `currency`. */
    unitAmount: number
    /** ISO 4217, lowercase as Stripe returns it. */
    currency: string
}

let cache: { at: number; prices: PlanPrice[] } | null = null
const TTL_MS = 5 * 60 * 1000

/** Test hook. */
export function resetPlanPriceCache() { cache = null }

/**
 * Reads each configured STRIPE_PRICE_* from Stripe. A price is published only
 * when Stripe says it is active, recurring on the matching interval, and has
 * a fixed amount; anything else (tiered, metered, archived, unreadable) is
 * left out so the app shows "price shown at checkout" instead of a guess.
 */
export async function loadPlanPrices(now = Date.now()): Promise<PlanPrice[]> {
    if (!isStripeConfigured) return []
    if (cache && now - cache.at < TTL_MS) return cache.prices
    const stripe = getStripe()
    const wanted = PLAN_TIERS.flatMap((tier) => BILLING_INTERVALS.map((interval) => ({ tier, interval, id: priceId(tier, interval) })))
    const results = await Promise.allSettled(wanted.map(async ({ tier, interval, id }) => {
        if (!id) return null
        const price = await stripe.prices.retrieve(id)
        const expected = interval === "annual" ? "year" : "month"
        if (!price.active || price.type !== "recurring" || price.recurring?.interval !== expected
            || (price.recurring?.interval_count ?? 1) !== 1 || price.billing_scheme !== "per_unit"
            || typeof price.unit_amount !== "number" || !price.currency) return null
        return { tier, interval, unitAmount: price.unit_amount, currency: price.currency } satisfies PlanPrice
    }))
    const prices = results.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : [])
    // Cache only complete reads so a transient failure is retried promptly.
    if (results.every((result) => result.status === "fulfilled")) cache = { at: now, prices }
    return prices
}
