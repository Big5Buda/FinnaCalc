import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { activitiesMemory } from "./snaptrade-activities-cache"
import { randomUUID } from "crypto"
import { activeSnapTradeClientId, getSnapTrade, snapTradeCredentials, type SnapTradeSession } from "./snaptrade"

/**
 * Server-side SnapTrade credential store.
 *
 * The SnapTrade { userId, userSecret } pair is the long-lived brokerage
 * credential. It used to live in a year-long httpOnly cookie on the client;
 * now it lives in the `snaptrade_users` table (supabase/snaptrade_users.sql),
 * keyed to the signed-in Supabase user and readable only with the
 * service_role key (RLS enabled, no policies). Consequences:
 *   - a stolen cookie or device backup no longer carries broker credentials
 *   - signing out of FinnaCalc ends brokerage access on that device
 *   - the link follows the account across devices
 *   - sessions can be revoked server-side by deleting the row
 *
 * Deliberately NOT migrated from the old cookie: an earlier version of this
 * module adopted any well-formed cookie into whichever account was signed in
 * on that browser/device, with no proof the cookie belonged to them — on a
 * shared device that silently and permanently binds one person's brokerage
 * credentials (and real-money trade authority) to someone else's account,
 * and pre-launch there are no real users depending on it. Anyone with an old
 * cookie just reconnects their broker once.
 */

const TABLE = "snaptrade_users"

let admin: SupabaseClient | null = null

function adminClient(): SupabaseClient {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) {
        throw new Error("Brokerage sessions aren't configured. Add SUPABASE_SERVICE_ROLE_KEY.")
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
            "The snaptrade_users table doesn't exist yet — run supabase/snaptrade_users.sql in the Supabase SQL editor."
        )
    }
    return new Error(error.message || "Brokerage session store error.")
}

type Row = { st_user_id?: string | null; st_user_secret?: string | null; client_id?: string | null }

function sessionFrom(data: Row): SnapTradeSession {
    if (!data.st_user_id || !data.st_user_secret || !data.client_id) {
        throw new Error("Brokerage credentials are incomplete. Your connection has been preserved; please contact support.")
    }
    return { userId: data.st_user_id, userSecret: data.st_user_secret, clientId: data.client_id }
}

/**
 * The app user's session under the ACTIVE SnapTrade key, or null if they have
 * none there yet.
 *
 * A user may also hold sessions recorded under another (inactive) key. Those
 * rows are preserved untouched for a possible reversal, but never read here:
 * an inactive key's credentials, connections and data are not served, and
 * nothing falls back to them. If the active key's own credentials are
 * incomplete this throws rather than selecting another key.
 */
export async function loadSession(appUserId: string): Promise<SnapTradeSession | null> {
    const clientId = activeSnapTradeClientId()
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("st_user_id, st_user_secret, client_id")
        .eq("user_id", appUserId)
        .eq("client_id", clientId)
        .maybeSingle()
    if (error) throw dbError(error)
    if (!data) return null
    const session = sessionFrom(data)
    if (session.clientId !== clientId) throw new Error("Brokerage session store returned another key's session.")
    return session
}

/**
 * Every stored session for the app user, under every key. Only account
 * deletion uses this: it must revoke all of them, each with its own key.
 * Callers must not use these sessions for reads.
 */
export async function loadAllSessions(appUserId: string): Promise<SnapTradeSession[]> {
    const { data, error } = await adminClient()
        .from(TABLE)
        .select("st_user_id, st_user_secret, client_id")
        .eq("user_id", appUserId)
    if (error) throw dbError(error)
    return (data ?? []).map(sessionFrom)
}

/** Delete only the exact (user, key, SnapTrade user) whose vendor deletion was accepted. */
export async function deleteSession(appUserId: string, session: Pick<SnapTradeSession, "clientId" | "userId">): Promise<void> {
    activitiesMemory.invalidate(appUserId)
    snapTradeCredentials(session.clientId)
    const { error } = await adminClient().rpc("delete_snaptrade_session", {
        p_user_id: appUserId, p_client_id: session.clientId, p_st_user_id: session.userId,
    })
    if (error) throw dbError(error)
}

/** A valid signature from a different key never authenticates this user's event. */
export async function snapTradeWebhookOwner(userId: string): Promise<string | null> {
    const { data, error } = await adminClient().from(TABLE).select("client_id")
        .eq("st_user_id", userId).maybeSingle()
    if (error) throw dbError(error)
    return data?.client_id ?? null
}

/**
 * Loads the user's active-key session, registering a brand-new SnapTrade user
 * under the active key (the connect flow) when none exists there yet. A
 * session the user holds under another key is left exactly as it is.
 *
 * Concurrent first-connects (double-tap, or web + iOS at once) are handled
 * without orphaning a SnapTrade user: a plain insert lets the primary key
 * (user_id, client_id) admit only the first writer; a losing request sees the
 * unique violation, reloads the winner and deletes the SnapTrade user it just
 * registered, so nothing is left live with no DB reference (SnapTrade bills per
 * connected user — an orphan would keep costing money and, if a portal tab for
 * it is still open, could attach a real brokerage connection nothing can ever
 * find again).
 *
 * The plain insert (no ON CONFLICT target) also works against the
 * pre-isolation primary key (user_id): there a user holding another key's row
 * gets a unique violation, no active session exists afterwards, and the
 * request fails closed after removing its unreferenced registration.
 */
export async function resolveOrCreateSession(appUserId: string): Promise<SnapTradeSession> {
    const existing = await loadSession(appUserId)
    if (existing) return existing

    const clientId = activeSnapTradeClientId()
    const st = getSnapTrade({ clientId })
    const reg = await st.authentication.registerSnapTradeUser({ userId: `finnacalc-${randomUUID()}` })
    const session: SnapTradeSession = {
        userId: reg.data.userId as string,
        userSecret: reg.data.userSecret as string,
        clientId,
    }
    const discard = async () => {
        try {
            await st.authentication.deleteSnapTradeUser({ userId: session.userId })
        } catch {
            console.error("[snaptrade-session] failed to clean up unreferenced SnapTrade registration.")
        }
    }
    if (!session.userId || !session.userSecret) {
        if (session.userId) await discard()
        throw new Error("Failed to create a brokerage session.")
    }

    const { error } = await adminClient()
        .from(TABLE)
        .insert({ user_id: appUserId, st_user_id: session.userId, st_user_secret: session.userSecret, client_id: clientId })
    // Any other failure is ambiguous (the row may have been written), so the
    // registration is only discarded once a reload proves it is unreferenced.
    let winner: SnapTradeSession | null
    try {
        winner = await loadSession(appUserId)
    } catch (reloadError) {
        if (error?.code === "23505") await discard()
        throw error ? dbError(error) : reloadError
    }
    if (winner?.userId === session.userId && winner.clientId === clientId) return winner
    // Lost the race, or the schema refused a second key's session. Delete the
    // now-unreferenced SnapTrade user just registered.
    await discard()
    if (winner) return winner
    throw error ? dbError(error) : new Error("Failed to create a brokerage session.")
}
