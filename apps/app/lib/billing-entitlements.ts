import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import type { BillingInterval, PlanTier } from "./stripe"

/**
 * Server-side subscription entitlement store.
 *
 * One row per user in `billing_entitlements` (supabase/billing_entitlements.sql),
 * written by the Stripe webhook and read by /api/billing/entitlement. Only the
 * service_role key can touch the table (RLS enabled, no policies), so the
 * client can never grant itself a tier — the webhook is the sole authority.
 */

const TABLE = "billing_entitlements"

let admin: SupabaseClient | null = null

function adminClient(): SupabaseClient {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) {
        throw new Error("Billing isn't configured. Add SUPABASE_SERVICE_ROLE_KEY.")
    }
    if (!admin) {
        admin = createClient(url, serviceRole, {
            auth: { autoRefreshToken: false, persistSession: false },
        })
    }
    return admin
}

/** Wraps Supabase errors with a hint when the table hasn't been created yet. */
function dbError(error: { code?: string; message?: string }): Error {
    if (error.code === "42P01") {
        return Object.assign(new Error(
            "The billing_entitlements table doesn't exist yet — run supabase/billing_entitlements.sql in the Supabase SQL editor."
        ), { storeCode: error.code })
    }
    return Object.assign(new Error(error.message || "Billing entitlement store error."), { storeCode: error.code })
}

export interface EntitlementRow {
    user_id: string
    stripe_customer_id: string | null
    stripe_subscription_id: string | null
    tier: PlanTier
    status: string
    billing_interval: BillingInterval | null
    current_period_end: string | null
}

/** The stored entitlement for an app user, or null if they never subscribed. */
export async function loadEntitlement(appUserId: string): Promise<EntitlementRow | null> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select(
            "user_id, stripe_customer_id, stripe_subscription_id, tier, status, billing_interval, current_period_end"
        )
        .eq("user_id", appUserId)
        .maybeSingle()
    if (error) throw dbError(error)
    return (data as EntitlementRow | null) ?? null
}

export type RecordResult = "recorded" | "stale" | "terminal_kept" | "kept_live_subscription"

/**
 * Records one Stripe observation atomically and in order (see
 * record_stripe_entitlement in supabase/billing_customers.sql). `observedAt`
 * is when the Stripe read that produced `row` STARTED, so a slower, older
 * read can never overwrite a newer one, and a canceled subscription can never
 * be revived by a stale "active" snapshot.
 */
export async function recordEntitlement(row: EntitlementRow, observedAt: Date): Promise<RecordResult> {
    const { data, error } = await adminClient().rpc("record_stripe_entitlement", {
        p_row: row, p_observed_at: observedAt.toISOString(),
    })
    if (error) throw dbError(error)
    return data as RecordResult
}

/**
 * Finds the app user for a Stripe customer — the fallback for webhook events
 * that carry no metadata (e.g. a subscription updated from the Dashboard).
 */
export async function findUserIdByCustomer(stripeCustomerId: string): Promise<string | null> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("user_id")
        .eq("stripe_customer_id", stripeCustomerId)
        .maybeSingle()
    if (error) throw dbError(error)
    return data?.user_id ?? null
}

/** The single place deciding which Stripe statuses count as "has the tier". */
export function entitlementIsActive(row: EntitlementRow | null): boolean {
    return row != null && ["active", "trialing"].includes(row.status)
}

/**
 * Whether a stored Stripe row grants access right now: an access status AND a
 * period that has not ended. The paid-feature gate has always required both;
 * every reader that answers "does this account have the plan" uses this so a
 * missed `customer.subscription.deleted` cannot extend a plan past its period.
 */
export function entitlementGrantsAccess(row: EntitlementRow | null, now = Date.now()): boolean {
    if (!entitlementIsActive(row)) return false
    const end = Date.parse(row?.current_period_end ?? "")
    return Number.isFinite(end) && end > now
}

/**
 * Statuses of a Stripe subscription that still exists and can bill or be
 * recovered. A second Checkout for a customer holding one of these would
 * create an overlapping subscription, so checkout refuses and points to the
 * portal instead. Only `canceled` and `incomplete_expired` are terminal.
 */
export const LIVE_STRIPE_STATUSES: readonly string[] = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]

export function stripeStatusIsLive(status: string | null | undefined): boolean {
    return status != null && LIVE_STRIPE_STATUSES.includes(status)
}
