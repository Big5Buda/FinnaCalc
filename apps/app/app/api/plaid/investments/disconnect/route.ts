import { disconnectItems } from "@/lib/plaid-disconnect"
import { PlaidStoreUnavailableError } from "@/lib/plaid-items"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { plaidJson, plaidReady, plaidUnavailable } from "@/lib/plaid-surfaces"

/**
 * Removes the caller's Investments Items, at Plaid first. Body {} removes
 * all of them in this environment, {"itemId": "..."} one; anything else,
 * including an empty body, is 400 before any removal. Bank Items are never
 * touched here.
 *
 * Deliberately not behind PLAID_INVESTMENTS_ENABLED or the plan check: a
 * user who lost the plan, or a deployment that switched the surface off,
 * must still be able to stop a live, billable Item.
 */
export const dynamic = "force-dynamic"

export async function POST(req: Request) {
    const notReady = plaidReady()
    if (notReady) return notReady
    const userId = await verifiedAppUserId(req)
    if (!userId) return plaidJson({ error: "Sign in to manage investment connections." }, 401)
    // An explicit {} means every Investments Item; anything malformed must
    // never fall through to that.
    let body: unknown
    try { body = JSON.parse(await req.text()) } catch { body = undefined }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return plaidJson({ error: "Invalid disconnect request.", code: "invalid_request" }, 400)
    }
    // Only exactly {} means "all": a mistyped selector such as {"itemID": …}
    // must not fall through to removing everything.
    if (Object.keys(body).some((key) => key !== "itemId")) {
        return plaidJson({ error: "Invalid disconnect request.", code: "invalid_request" }, 400)
    }
    const rawItemId = (body as { itemId?: unknown }).itemId
    if (rawItemId !== undefined && (typeof rawItemId !== "string" || !rawItemId.trim() || rawItemId.length > 200)) {
        return plaidJson({ error: "Invalid disconnect request.", code: "invalid_request" }, 400)
    }
    const itemId = typeof rawItemId === "string" ? rawItemId : null
    try {
        const { removed, failures, remaining } = await disconnectItems(userId, "investments", itemId)
        if (failures.length > 0) {
            return plaidJson({
                removed,
                error: `Couldn't disconnect ${failures.join(", ")}. Nothing was deleted for those, so you can try again.`,
            }, 502)
        }
        return plaidJson({ removed, remaining })
    } catch (error) {
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        return plaidJson({ error: "Couldn't disconnect the investment account." }, 500)
    }
}
