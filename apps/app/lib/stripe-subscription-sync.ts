import type Stripe from "stripe"
import { getStripe, intervalForPriceId, isStripeConfigured, tierForPriceId } from "./stripe"
import {
    findUserIdByCustomer,
    loadEntitlement,
    recordEntitlement,
    stripeStatusIsLive,
    type EntitlementRow,
    type RecordResult,
} from "./billing-entitlements"
import { findUserIdByBillingCustomer, loadBillingCustomerId } from "./billing-customers"

/**
 * Mirrors Stripe subscriptions into billing_entitlements from Stripe's
 * CURRENT state, never from an event payload alone.
 *
 * Webhooks arrive late, twice, and out of order. Reading the subscription
 * back from Stripe when an event lands means a replayed `updated` cannot
 * undo a later cancellation, and the account read (/api/billing/account) can
 * repair a missed or delayed webhook from the same source. Nothing a browser
 * or app sends can reach this: the inputs are Stripe ids looked up with the
 * server's secret key.
 */

/** Bounded Stripe reads: an account read or webhook never hangs on Stripe. */
const STRIPE_READ = { timeout: 8_000, maxNetworkRetries: 1 } as const

export function customerIdOf(sub: Pick<Stripe.Subscription, "customer">): string | null {
    return typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null
}

/** The row a subscription describes, or null when its price is not ours. */
export function rowForSubscription(sub: Stripe.Subscription, userId: string, forcedStatus?: string): EntitlementRow | null {
    const item = sub.items?.data?.[0]
    const price = item?.price?.id ?? null
    const tier = tierForPriceId(price)
    if (!tier) return null
    // current_period_end lives on the subscription in older Stripe API
    // versions and on the item in newer ones — read whichever is present.
    const periodEnd =
        (sub as unknown as { current_period_end?: number }).current_period_end ??
        (item as unknown as { current_period_end?: number })?.current_period_end ??
        null
    return {
        user_id: userId,
        stripe_customer_id: customerIdOf(sub),
        stripe_subscription_id: sub.id,
        tier,
        status: forcedStatus ?? sub.status,
        billing_interval: intervalForPriceId(price),
        current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    }
}

async function userIdForSubscription(sub: Stripe.Subscription, hintedUserId: string | null): Promise<string | null> {
    const metadataUser = typeof sub.metadata?.app_user_id === "string" && sub.metadata.app_user_id
        ? sub.metadata.app_user_id : null
    if (hintedUserId && metadataUser && hintedUserId !== metadataUser) {
        // Two sources disagree about the owner: record nothing rather than
        // grant one account another account's plan.
        console.error("[billing-sync] conflicting owner for subscription", sub.id)
        return null
    }
    if (hintedUserId ?? metadataUser) return hintedUserId ?? metadataUser
    const customerId = customerIdOf(sub)
    if (!customerId) return null
    return (await findUserIdByBillingCustomer(customerId).catch(() => null))
        ?? await findUserIdByCustomer(customerId)
}

export type RecordOutcome = RecordResult | "unattributed" | "unknown_price"

/**
 * Records one subscription for its account, in order. `observedAt` is when
 * the Stripe read that returned `sub` started. The database decides
 * atomically (record_stripe_entitlement): an older observation never
 * replaces a newer one, a terminal subscription is never revived, and an old
 * subscription's late deletion never ends the live plan on file.
 */
export async function recordStripeSubscription(
    sub: Stripe.Subscription,
    hintedUserId: string | null,
    observedAt: Date,
    forcedStatus?: string,
): Promise<RecordOutcome> {
    const userId = await userIdForSubscription(sub, hintedUserId)
    if (!userId) {
        console.error("[billing-sync] no app user for subscription", sub.id)
        return "unattributed"
    }
    const row = rowForSubscription(sub, userId, forcedStatus)
    if (!row) {
        console.error("[billing-sync] unknown price on subscription", sub.id)
        return "unknown_price"
    }
    return recordEntitlement(row, observedAt)
}

/** Retrieves the subscription's current state; a deleted one reads as canceled. */
export async function currentSubscription(id: string): Promise<{ sub: Stripe.Subscription; forcedStatus?: string } | null> {
    try {
        return { sub: await getStripe().subscriptions.retrieve(id, {}, STRIPE_READ) }
    } catch (err) {
        if ((err as { code?: string })?.code === "resource_missing") return null
        throw err
    }
}

export interface ReconciledStripeState {
    row: EntitlementRow | null
    /** Whether the live subscription will bill again; null when unknown. */
    renews: boolean | null
    customerId: string | null
}

/**
 * The account's Stripe entitlement from Stripe's current state, recorded in
 * billing_entitlements through the ordered write. Used by the authenticated account
 * read so a paid checkout shows up even if its webhook is late, and so an
 * expiry or cancellation is reflected without waiting for one. Falls back to
 * the stored row (renewal unknown) when Stripe cannot be reached.
 */
export async function reconcileStripeEntitlement(userId: string): Promise<ReconciledStripeState> {
    const stored = await loadEntitlement(userId)
    const storedCustomer = await loadBillingCustomerId(userId).catch(() => null)
    const customerId = stored?.stripe_customer_id ?? storedCustomer
    if (!isStripeConfigured) return { row: stored, renews: null, customerId }
    const observedAt = new Date()
    try {
        let live: Stripe.Subscription | null = null
        if (stored?.stripe_subscription_id) {
            const current = await currentSubscription(stored.stripe_subscription_id)
            if (current && stripeStatusIsLive(current.sub.status)) live = current.sub
            else if (current) await recordStripeSubscription(current.sub, userId, observedAt)
        }
        if (!live && customerId) {
            const list = await getStripe().subscriptions.list({ customer: customerId, status: "all", limit: 100 }, STRIPE_READ)
            live = list.data
                .filter((sub) => stripeStatusIsLive(sub.status) && rowForSubscription(sub, userId) != null)
                .sort((a, b) => b.created - a.created)[0] ?? null
        }
        if (live) {
            const outcome = await recordStripeSubscription(live, userId, observedAt)
            // Answer with what is on file now: if a newer observation won,
            // that one describes the account, not this read.
            const row = outcome === "recorded" ? rowForSubscription(live, userId) : await loadEntitlement(userId)
            const describesLive = row?.stripe_subscription_id === live.id && row?.status === live.status
            return {
                row,
                renews: describesLive ? !live.cancel_at_period_end && live.cancel_at == null : null,
                customerId: customerIdOf(live) ?? customerId,
            }
        }
        return { row: await loadEntitlement(userId), renews: null, customerId }
    } catch (err) {
        console.warn("[billing-sync] Stripe reconcile unavailable", (err as { code?: string })?.code ?? "unknown")
        return { row: stored, renews: null, customerId }
    }
}
