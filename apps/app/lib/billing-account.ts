import { loadActiveAppleGrants } from "./apple-entitlement-store"
import { BANK_ADDON_PRODUCT_ID, type AppleGrant } from "./apple-subscriptions"
import { entitlementGrantsAccess, stripeStatusIsLive, type EntitlementRow } from "./billing-entitlements"
import { isStripeConfigured, type BillingInterval, type PlanTier } from "./stripe"
import { reconcileStripeEntitlement, type ReconciledStripeState } from "./stripe-subscription-sync"

/** Apple's own subscription management page; opens Settings on iOS. */
export const APPLE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions"

export type BillingProvider = "stripe" | "apple"
export type CheckoutBlock = "apple_subscription_active" | "stripe_subscription_active" | "not_configured"

/**
 * What /api/billing/account answers: one account's plan across both billing
 * providers. Stripe (card, web checkout) is how plans are sold now; App Store
 * subscriptions bought by earlier iOS builds keep working until they expire
 * or are revoked, verified server-side exactly as before.
 */
export interface BillingAccount {
    active: boolean
    tier: PlanTier | null
    interval: BillingInterval | null
    provider: BillingProvider | null
    currentPeriodEnd: string | null
    /** Stripe only: whether the plan bills again. Null when unknown. */
    renews: boolean | null
    stripe: { configured: boolean; status: string | null; canManage: boolean }
    apple: {
        active: boolean
        tier: PlanTier | null
        interval: BillingInterval | null
        expiresAt: string | null
        bankAddOns: number
        manageURL: string
    }
    checkoutBlockedReason: CheckoutBlock | null
}

const RANK: Record<PlanTier, number> = { plus: 1, trader: 1, pro: 2 }

/** One date format on the wire (JS ISO, millisecond precision, Z), whatever Postgres returned. */
function iso(value: string | null | undefined): string | null {
    const time = Date.parse(value ?? "")
    return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function appleInterval(productId: string): BillingInterval | null {
    const match = /\.(?:plus|trader|pro)\.(monthly|annual)$/.exec(productId)
    return match ? match[1] as BillingInterval : null
}

/** Pure composition, exported for tests. */
export function composeBillingAccount(
    appleGrants: AppleGrant[],
    stripe: ReconciledStripeState,
    stripeConfigured: boolean,
    now = Date.now(),
): BillingAccount {
    const plans = appleGrants
        .filter((grant): grant is AppleGrant & { tier: PlanTier } =>
            (grant.tier === "plus" || grant.tier === "trader" || grant.tier === "pro")
            && Date.parse(grant.expiresAt) > now)
        .sort((a, b) => RANK[b.tier] - RANK[a.tier] || Date.parse(b.expiresAt) - Date.parse(a.expiresAt))
    const apple = plans[0] ?? null
    const bankAddOns = appleGrants.filter((grant) => grant.tier === "bank_addon"
        && grant.productId === BANK_ADDON_PRODUCT_ID && Date.parse(grant.expiresAt) > now).length

    const row: EntitlementRow | null = stripe.row
    const stripeActive = entitlementGrantsAccess(row, now)
    const useStripe = stripeActive && row != null && (!apple || RANK[row.tier] >= RANK[apple.tier])

    const tier: PlanTier | null = useStripe ? row!.tier : apple?.tier ?? null
    const blocked: CheckoutBlock | null = apple ? "apple_subscription_active"
        : stripeActive || stripeStatusIsLive(row?.status) ? "stripe_subscription_active"
            : stripeConfigured ? null : "not_configured"
    return {
        active: tier != null,
        tier,
        interval: useStripe ? row!.billing_interval : apple ? appleInterval(apple.productId) : null,
        provider: useStripe ? "stripe" : apple ? "apple" : null,
        currentPeriodEnd: iso(useStripe ? row!.current_period_end : apple?.expiresAt),
        renews: useStripe ? stripe.renews : null,
        stripe: {
            configured: stripeConfigured,
            status: row?.status ?? null,
            canManage: stripeConfigured && stripe.customerId != null,
        },
        apple: {
            active: apple != null,
            tier: apple?.tier ?? null,
            interval: apple ? appleInterval(apple.productId) : null,
            expiresAt: iso(apple?.expiresAt),
            bankAddOns,
            manageURL: APPLE_SUBSCRIPTIONS_URL,
        },
        checkoutBlockedReason: blocked,
    }
}

/**
 * Reads both providers. Throws when either store cannot be read and nothing
 * active was found in the other: an unknown answer must not read as "free".
 */
export async function loadBillingAccount(userId: string): Promise<BillingAccount> {
    const [apple, stripe] = await Promise.allSettled([loadActiveAppleGrants(userId), reconcileStripeEntitlement(userId)])
    const grants = apple.status === "fulfilled" ? apple.value : []
    const stripeState: ReconciledStripeState = stripe.status === "fulfilled" ? stripe.value
        : { row: null, renews: null, customerId: null }
    if (apple.status === "rejected" || stripe.status === "rejected") {
        // Partial knowledge cannot say which provider to manage or whether
        // checkout is safe, and a missing plan must not read as "free". The
        // paid-feature gate still grants from whichever store answered.
        throw new Error("entitlement_unavailable")
    }
    return composeBillingAccount(grants, stripeState, isStripeConfigured)
}
