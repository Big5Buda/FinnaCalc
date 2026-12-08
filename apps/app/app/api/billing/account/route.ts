import { NextRequest, NextResponse } from "next/server"
import { loadBillingAccount } from "@/lib/billing-account"
import { verifiedAppUserId } from "@/lib/supabase-auth"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const NO_STORE = { "Cache-Control": "no-store, private" }

// The iOS app's read side of billing: one account's plan across Stripe (how
// plans are sold now) and App Store subscriptions linked by earlier builds.
// Answers even while Stripe is unconfigured, because legacy App Store plans
// still need to show. The web keeps using /api/billing/entitlement, unchanged.
export async function GET(req: NextRequest) {
    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) {
        return NextResponse.json({ error: "Sign in to view your plan." }, { status: 401, headers: NO_STORE })
    }
    try {
        return NextResponse.json(await loadBillingAccount(appUserId), { headers: NO_STORE })
    } catch {
        return NextResponse.json({
            code: "entitlement_unavailable",
            error: "Your plan couldn't be checked right now. Try again shortly.",
        }, { status: 503, headers: NO_STORE })
    }
}
