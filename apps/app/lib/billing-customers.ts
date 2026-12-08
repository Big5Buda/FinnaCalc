import { createClient, type SupabaseClient } from "@supabase/supabase-js"

/**
 * One Stripe customer per FinnaCalc account, and the per-account lease that
 * serializes Checkout creation (supabase/billing_customers.sql).
 *
 * The customer is recorded before any subscription exists, so the server can
 * read that customer's current subscriptions from Stripe even when a webhook
 * is late, and so a second checkout attempt reuses it instead of starting a
 * parallel billing history. Service role only, like billing_entitlements.
 */

const TABLE = "billing_customers"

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

export class BillingCustomerStoreError extends Error {
    constructor(message: string, readonly storeCode?: string) { super(message) }
}

function storeError(error: { code?: string; message?: string }): BillingCustomerStoreError {
    // 42P01 table missing, 42883/PGRST202 function missing: the migration has not run.
    if (error.code === "42P01" || error.code === "42883" || error.code === "PGRST202" || error.code === "PGRST205") {
        return new BillingCustomerStoreError(
            "Checkout isn't set up yet — run supabase/billing_customers.sql in the Supabase SQL editor.", error.code)
    }
    return new BillingCustomerStoreError("Billing storage is unavailable.", error.code)
}

export interface CheckoutReservation {
    token: string
    customerId: string | null
}

/** The lease for one checkout attempt, or null while another attempt holds it. */
export async function reserveCheckout(userId: string, token: string, leaseSeconds = 60): Promise<CheckoutReservation | null> {
    const { data, error } = await adminClient().rpc("reserve_billing_checkout", {
        p_user_id: userId, p_token: token, p_lease_seconds: leaseSeconds,
    })
    if (error) throw storeError(error)
    const row = (Array.isArray(data) ? data[0] : data) as { out_granted?: boolean; out_customer_id?: string | null } | null
    if (!row?.out_granted) return null
    return { token, customerId: row.out_customer_id ?? null }
}

/** Records the account's customer. Only the lease holder can, and only once. */
export async function storeBillingCustomer(userId: string, token: string, customerId: string): Promise<boolean> {
    const { data, error } = await adminClient().rpc("set_billing_customer", {
        p_user_id: userId, p_token: token, p_customer_id: customerId,
    })
    if (error) throw storeError(error)
    return data === true
}

/** Whether the caller still holds the lease; extends it when it does. */
export async function extendCheckout(userId: string, token: string, leaseSeconds = 60): Promise<boolean> {
    const { data, error } = await adminClient().rpc("extend_billing_checkout", {
        p_user_id: userId, p_token: token, p_lease_seconds: leaseSeconds,
    })
    if (error) throw storeError(error)
    return data === true
}

export async function releaseCheckout(userId: string, token: string): Promise<void> {
    const { error } = await adminClient().rpc("release_billing_checkout", { p_user_id: userId, p_token: token })
    if (error) throw storeError(error)
}

/** The stored customer for an account, or null when none has been created. */
export async function loadBillingCustomerId(userId: string): Promise<string | null> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("stripe_customer_id")
        .eq("user_id", userId)
        .maybeSingle()
    if (error) throw storeError(error)
    return (data as { stripe_customer_id?: string | null } | null)?.stripe_customer_id ?? null
}

/** The account a Stripe customer belongs to, for webhook attribution. */
export async function findUserIdByBillingCustomer(customerId: string): Promise<string | null> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("user_id")
        .eq("stripe_customer_id", customerId)
        .maybeSingle()
    if (error) throw storeError(error)
    return (data as { user_id?: string } | null)?.user_id ?? null
}
