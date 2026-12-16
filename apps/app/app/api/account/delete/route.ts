import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { deleteItem, loadAllItems } from "@/lib/plaid-items"
import { getPlaidClient, isPlaidConfigured, isPlaidEnvironment, plaidErrorCode, type PlaidEnvironment } from "@/lib/plaid"
import { deleteAllTranscripts } from "@/lib/ai-transcript"
import { AppleIdentityMismatchError, revokeAppleAuthorization } from "@/lib/apple-revocation"

export const runtime = "nodejs"

// Permanently deletes the caller's Supabase account. Deletion can only be done
// with the service_role key, which must never reach the client — so the app
// hits this endpoint with its Supabase access token, and we resolve the user
// id from that token server-side (never trusting a client-supplied id).
export async function POST(req: NextRequest) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) {
        return NextResponse.json(
            { error: "Account deletion isn't configured. Add SUPABASE_SERVICE_ROLE_KEY." },
            { status: 503 }
        )
    }

    const authHeader = req.headers.get("authorization") ?? ""
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    if (!token) {
        return NextResponse.json({ error: "Not authenticated." }, { status: 401 })
    }

    // Admin client — server-only, no session persistence.
    const admin = createClient(url, serviceRole, {
        auth: { autoRefreshToken: false, persistSession: false },
    })

    // Verify the caller's token and resolve their user id. A revoked/expired
    // token yields no user, so deletion requires a genuinely-signed-in caller.
    const { data: userData, error: userErr } = await admin.auth.getUser(token)
    if (userErr || !userData?.user) {
        return NextResponse.json({ error: "Invalid or expired session." }, { status: 401 })
    }

    // A legacy authorization must be retired before its owner can cascade away.
    // Read only the owner's ID, never credentials. No vendor SDK or API calls.
    try {
        const { data, error } = await admin.from("snaptrade_users")
            .select("user_id").eq("user_id", userData.user.id).limit(1)
        if (error || !data || data.length) {
            return NextResponse.json({ error: "Please contact support to check for a previous brokerage connection before deleting your account." }, { status: 503 })
        }
    } catch {
        return NextResponse.json({ error: "Account connections could not be verified. Please try again." }, { status: 503 })
    }

    const payload: unknown = await req.json().catch(() => ({}))
    const body = payload && typeof payload === "object" ? payload as { appleAuthorizationCode?: unknown } : {}
    const appleIdentities = userData.user.identities?.filter((identity) => identity.provider === "apple") ?? []
    let appleRevocation: "not_required" | "revoked" | "manual_required" = "not_required"
    if (appleIdentities.length > 0 || userData.user.app_metadata?.provider === "apple") {
        appleRevocation = "manual_required"
        const code = body.appleAuthorizationCode
        if (typeof code === "string" && code.length > 0 && code.length <= 4096) {
            const subjects = appleIdentities.flatMap((identity) => {
                const subject = identity.identity_data?.sub ?? identity.id
                return typeof subject === "string" ? [subject] : []
            })
            try {
                await revokeAppleAuthorization(code, subjects)
                appleRevocation = "revoked"
            } catch (error) {
                if (error instanceof AppleIdentityMismatchError) {
                    return NextResponse.json({ error: error.message }, { status: 403 })
                }
                // TN3194 requires account deletion even when tokens cannot be
                // obtained. The client must explain how to revoke manually.
                // Never log authorization codes, token responses or secrets.
                console.warn("[/api/account/delete] Apple revocation unavailable; manual revocation required.")
            }
        }
    }

    // Revoke live Plaid Items before their access tokens disappear. A failed
    // removal keeps the account and its credentials available for a retry;
    // deleting the rows first would strand a billable, still-authorized Item.
    // Every environment and product is covered, each Item with its own
    // environment's secret. If any Item's environment cannot be called from
    // this deployment (unknown legacy row, or the other environment's secret
    // is not configured) nothing is revoked and the account is retained: the
    // auth delete would cascade those rows away with no way left to stop them.
    try {
        const items = await loadAllItems(userData.user.id)
        const unreachable = items.some((item) => !isPlaidEnvironment(item.environment) || !isPlaidConfigured(item.environment))
        if (unreachable) {
            return NextResponse.json({ error: "Bank disconnection is temporarily unavailable. Your account has not been deleted. Please try again." }, { status: 503 })
        }
        for (const item of items) {
            try {
                await getPlaidClient(item.environment as PlaidEnvironment).itemRemove({ access_token: item.accessToken })
            } catch (error) {
                const code = plaidErrorCode(error)
                if (code !== "ITEM_NOT_FOUND" && code !== "INVALID_ACCESS_TOKEN") throw error
            }
            // Per row, after its own removal: a credential is never deleted
            // for an Item that was not revoked.
            await deleteItem(userData.user.id, item.itemId)
        }
        // An Item linked while this ran was not in the snapshot and is still
        // live. Retain the account rather than cascade its credential away.
        if ((await loadAllItems(userData.user.id)).length > 0) {
            return NextResponse.json({ error: "A connection was added while your account was being deleted. Your account has not been deleted. Please try again." }, { status: 409 })
        }
    } catch {
        console.error("[/api/account/delete] Bank disconnection failed; account retained for retry.")
        return NextResponse.json({ error: "Couldn't disconnect your banks. Your account has not been deleted. Please try again." }, { status: 502 })
    }

    // Forget every AI answer recorded for this user. Same reasoning as the
    // Plaid rows: they cascade with the auth user, but deleting first means a
    // failed user deletion never leaves a person's conversations behind.
    try {
        await deleteAllTranscripts(userData.user.id)
    } catch (err) {
        console.error("[/api/account/delete] transcript teardown failed:", err)
    }

    const { error: delErr } = await admin.auth.admin.deleteUser(userData.user.id)
    if (delErr) {
        return NextResponse.json(
            { error: delErr.message || "Failed to delete account." },
            { status: 500 }
        )
    }

    return NextResponse.json({ deleted: true, appleRevocation })
}
