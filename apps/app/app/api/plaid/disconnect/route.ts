import { NextRequest, NextResponse } from "next/server"
import { isPlaidConfigured } from "@/lib/plaid"
import { PlaidStoreUnavailableError } from "@/lib/plaid-items"
import { disconnectItems } from "@/lib/plaid-disconnect"
import { verifiedAppUserId } from "@/lib/supabase-auth"

/**
 * Hangs up on a linked bank, at Plaid as well as here.
 *
 * A stored access_token is a live Plaid Item, and a live Item is billed for
 * whether or not anybody reads it. Until this route existed there was no way
 * to end one: `deleteItem` forgot our copy of the token while Plaid carried on
 * counting the Item, so a user who cancelled kept costing money forever and
 * the only cure was the Plaid dashboard.
 *
 * Order matters. `/item/remove` goes first, and only a confirmed removal (or a
 * token Plaid already considers dead) lets the row go. Deleting our row first
 * and failing at Plaid would leave an Item nobody can reach: still billed,
 * with the credential to stop it thrown away.
 *
 * Idempotent by design. Plaid answers ITEM_NOT_FOUND or INVALID_ACCESS_TOKEN
 * for something already gone, and both are treated as success, because the
 * caller asked for the Item to stop existing and it does not exist. Users
 * explicitly request disconnection; a plan change does not invoke this route.
 *
 * Body: {} removes every Transactions Item this deployment's environment
 * holds for the user, {"itemId": "..."} removes one. Investments Items have
 * their own route (/api/plaid/investments/disconnect).
 */
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest) {
    if (!isPlaidConfigured()) {
        return NextResponse.json({ error: "Bank connections aren't configured." }, { status: 503 })
    }

    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) {
        return NextResponse.json({ error: "Sign in to manage bank connections." }, { status: 401 })
    }

    let itemId: string | null = null
    try {
        const body = await req.json()
        itemId = typeof body?.itemId === "string" && body.itemId ? body.itemId : null
    } catch {
        // No body is the "remove everything" case, not an error.
    }

    try {
        const { removed, failures, remaining, targeted } = await disconnectItems(appUserId, "transactions", itemId)

        // Nothing linked is a success: the caller wanted no live items and
        // there are none. A repeated confirmed action is harmless.
        if (targeted === 0) return NextResponse.json({ removed: 0, remaining })

        // Delete only items whose vendor revocation completed. A new bank
        // linked concurrently was not in this removal snapshot; deleting
        // every row would lose its live credential without revoking it.

        if (failures.length > 0) {
            return NextResponse.json(
                {
                    removed,
                    error: `Couldn't disconnect ${failures.join(", ")}. Nothing was deleted for those, so you can try again.`,
                },
                { status: 502 }
            )
        }
        return NextResponse.json({ removed })
    } catch (err: any) {
        if (err instanceof PlaidStoreUnavailableError) {
            return NextResponse.json({ error: err.message, code: "plaid_unavailable" }, { status: 503 })
        }
        return NextResponse.json(
            { error: err?.message || "Couldn't disconnect the bank." },
            { status: 500 }
        )
    }
}
