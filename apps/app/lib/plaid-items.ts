import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { activePlaidEnvironment, isPlaidEnvironment, type PlaidEnvironment } from "./plaid"

/**
 * Server-side Plaid item store.
 *
 * A Plaid access_token is the long-lived credential for one linked
 * institution. It lives in the `plaid_items` table (supabase/plaid_items.sql),
 * keyed to the signed-in Supabase user and readable only with the
 * service_role key (RLS enabled, no policies).
 *
 * Before this existed, every Plaid route exchanged a fresh public_token, made
 * one call, and discarded the token, so a linked bank could never be re-read:
 * transactions were an import-once snapshot and balances weren't fetched at
 * all. Persisting the token is what makes refresh — and therefore a current
 * balance — possible.
 */

const TABLE = "plaid_items"

/**
 * The cap is per account now: two included, plus one for each bank add-on
 * held (lib/bank-allowance.ts). The number is not a constant here any more
 * because three copies of it, in TypeScript, in SQL and in an error string,
 * is how a paid connection gets refused by whichever copy was not updated.
 */
export class BankConnectionLimitError extends Error {
    constructor(readonly allowance: number) {
        super(`Your plan includes ${allowance} bank login${allowance === 1 ? "" : "s"}. `
            + "Disconnect a bank in Connected accounts before adding another.")
    }
}
export class BankConnectionOwnershipError extends Error {
    constructor() { super("This bank connection belongs to another account. Connect your own bank login.") }
}
export class InvestmentConnectionLimitError extends Error {
    constructor(readonly allowance: number) {
        super(`Your plan includes ${allowance} investment account login${allowance === 1 ? "" : "s"}. `
            + "Disconnect one before adding another.")
    }
}
export class InvestmentConnectionOwnershipError extends Error {
    constructor() { super("This investment connection belongs to another account. Connect your own login.") }
}
/** The store lacks plaid_item_scope.sql, or this deployment's PLAID_ENV is invalid. Callers answer 503. */
export class PlaidStoreUnavailableError extends Error {
    constructor(message = "Bank connections are temporarily unavailable.") { super(message) }
}

let admin: SupabaseClient | null = null

function adminClient(): SupabaseClient {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) {
        throw new Error("Bank connections aren't configured. Add SUPABASE_SERVICE_ROLE_KEY.")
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
        return new Error(
            "The plaid_items table doesn't exist yet — run supabase/plaid_items.sql in the Supabase SQL editor."
        )
    }
    // Missing plaid_env/product columns or the scoped admission function.
    // Never fall back to an unscoped read: that is the read that would hand
    // a Sandbox credential to a production deployment or vice versa.
    if (error.code === "42703" || error.code === "42883" || error.code === "PGRST202" || error.code === "PGRST204") {
        return new PlaidStoreUnavailableError(
            "Bank connections are unavailable until supabase/plaid_item_scope.sql is applied."
        )
    }
    return new Error(error.message || "Bank connection store error.")
}

/** What a stored Item was linked for. Budget and brokerage Items never mix. */
export type PlaidProduct = "transactions" | "investments"

export interface PlaidItem {
    itemId: string
    accessToken: string
    institution: string | null
    /** When the login was first linked. Present on reads, absent on writes. */
    linkedAt?: string
    /** Present on reads. null only for a legacy row whose environment is unknown. */
    environment?: PlaidEnvironment | "development" | null
    product?: PlaidProduct
}

function activeEnvironmentOrThrow(): PlaidEnvironment {
    const environment = activePlaidEnvironment()
    if (!environment) throw new PlaidStoreUnavailableError("Bank connections aren't configured: PLAID_ENV is invalid.")
    return environment
}

function mapRow(row: any): PlaidItem {
    const environment = isPlaidEnvironment(row.plaid_env) || row.plaid_env === "development" ? row.plaid_env : null
    return {
        itemId: row.item_id,
        accessToken: row.access_token,
        institution: row.institution ?? null,
        ...(row.created_at ? { linkedAt: row.created_at } : {}),
        environment,
        product: row.product === "investments" ? "investments" : "transactions",
    }
}

/**
 * Every Item this user linked for `product` in THIS deployment's Plaid
 * environment. Items another environment created in the same store are
 * invisible here: they cannot be read with this deployment's secret, must not
 * consume its allowance, and are disconnected by the deployment that owns
 * them (or by account deletion, which sees everything).
 */
export async function loadItems(appUserId: string, product: PlaidProduct = "transactions"): Promise<PlaidItem[]> {
    const environment = activeEnvironmentOrThrow()
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("item_id, access_token, institution, created_at, plaid_env, product")
        // Oldest first, so "the ones your plan includes" is answerable: the
        // add-on buys capacity rather than a named bank, and the honest way
        // to say which login it is paying for is the order they were linked.
        .order("created_at", { ascending: true })
        .eq("user_id", appUserId)
        .eq("plaid_env", environment)
        .eq("product", product)
    if (error) throw dbError(error)
    return (data ?? []).map(mapRow)
}

/**
 * Every Item this user holds, in every environment and for every product,
 * including legacy rows whose environment is unknown. Only teardown paths
 * (account deletion, inactivity cleanup) use this, and they pick the client
 * by each Item's own environment.
 */
export async function loadAllItems(appUserId: string): Promise<PlaidItem[]> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("item_id, access_token, institution, created_at, plaid_env, product")
        .order("created_at", { ascending: true })
        .eq("user_id", appUserId)
    if (error) throw dbError(error)
    return (data ?? []).map(mapRow)
}

/**
 * Records a freshly exchanged token in this deployment's environment.
 * Upserts on item_id so re-linking an institution replaces its token instead
 * of leaving a stale row that would fail on the next read.
 */
export async function saveItem(
    appUserId: string,
    item: PlaidItem,
    allowance: number,
    product: PlaidProduct = "transactions",
): Promise<void> {
    // The SQL function serializes new links per account and counts only the
    // same environment and product. A read/count followed by a client-side
    // upsert would let simultaneous requests exceed the cap. The allowance is
    // passed in rather than read there: entitlements are the application's
    // business, and the function stays a lock and a count.
    const environment = activeEnvironmentOrThrow()
    const { error } = await adminClient().rpc("save_plaid_item_scoped", {
        p_user_id: appUserId, p_item_id: item.itemId,
        p_access_token: item.accessToken, p_institution: item.institution,
        p_max_items: allowance, p_plaid_env: environment, p_product: product,
    })
    const investments = product === "investments"
    if (error?.message?.includes("plaid_connection_limit_reached")) {
        throw investments ? new InvestmentConnectionLimitError(allowance) : new BankConnectionLimitError(allowance)
    }
    // A different account owns it, or this account holds it for the other
    // product or environment. Either way the new token must not be stored.
    if (error?.message?.includes("item_owned_by_another_account") || error?.message?.includes("item_scope_conflict")) {
        throw investments ? new InvestmentConnectionOwnershipError() : new BankConnectionOwnershipError()
    }
    if (error) throw dbError(error)
}

/** Resolve an ambiguous save before deciding whether a vendor rollback is safe. */
export async function loadItemOwner(itemId: string): Promise<string | null> {
    const { data, error } = await adminClient().from(TABLE).select("user_id").eq("item_id", itemId).maybeSingle()
    if (error) throw dbError(error)
    return data?.user_id ?? null
}

/** Forgets one Item (its vendor removal was confirmed). item_id is globally unique. */
export async function deleteItem(appUserId: string, itemId: string): Promise<void> {
    const { error } = await adminClient()
        .from(TABLE)
        .delete()
        .eq("user_id", appUserId)
        .eq("item_id", itemId)
    if (error) throw dbError(error)
}

/** Forgets every Item in every environment — used when an account is deleted. */
export async function deleteAllItems(appUserId: string): Promise<void> {
    const { error } = await adminClient().from(TABLE).delete().eq("user_id", appUserId)
    if (error) throw dbError(error)
}

/**
 * Atomically claims a paid real-time balance read for each Item whose last
 * claim is older than `cooldownSeconds`. Returns the claimed item ids; the
 * rest are cooling down. Claimed before the Plaid call so concurrent taps
 * cannot both bill.
 */
export async function claimBalanceRefresh(
    appUserId: string, itemIds: string[], cooldownSeconds: number,
): Promise<Set<string>> {
    const environment = activeEnvironmentOrThrow()
    const { data, error } = await adminClient().rpc("claim_plaid_balance_refresh", {
        p_user_id: appUserId, p_item_ids: itemIds, p_plaid_env: environment, p_cooldown_seconds: cooldownSeconds,
    })
    if (error) throw dbError(error)
    const rows = Array.isArray(data) ? data : []
    return new Set(rows.map((row: any) => typeof row === "string" ? row : row?.item_id).filter((id: unknown): id is string => typeof id === "string"))
}
