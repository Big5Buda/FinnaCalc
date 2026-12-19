import { NextRequest, NextResponse } from "next/server"
import { getStripe, isStripeConfigured } from "@/lib/stripe"
import { loadEntitlement } from "@/lib/billing-entitlements"
import { loadBillingCustomerId } from "@/lib/billing-customers"
import { verifiedAppUserId } from "@/lib/supabase-auth"

export const runtime = "nodejs"

// Returns a Stripe customer-portal URL where the user manages the
// subscription themselves — switch plans, change card, cancel, see invoices.
// Plan changes land back in billing_entitlements via the subscription
// webhooks, so the app needs no proration UI of its own. A customer whose
// subscription ended keeps portal access for invoices and payment details.
export async function POST(req: NextRequest) {
    if (!isStripeConfigured) {
        return NextResponse.json({ error: "Subscriptions aren't configured." }, { status: 503 })
    }
    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) {
        return NextResponse.json({ error: "Sign in to manage your plan." }, { status: 401 })
    }
    // The body is optional (the web sends none); only `platform` is read.
    let platform: string | undefined
    try {
        const parsed: unknown = await req.json()
        if (parsed && typeof parsed === "object" && typeof (parsed as { platform?: unknown }).platform === "string") {
            platform = (parsed as { platform: string }).platform
        }
    } catch {
        platform = undefined
    }

    try {
        const entitlement = await loadEntitlement(appUserId)
        const customerId = entitlement?.stripe_customer_id
            ?? await loadBillingCustomerId(appUserId).catch(() => null)
        if (!customerId) {
            return NextResponse.json({ error: "No subscription found." }, { status: 404 })
        }
        const origin = new URL(req.url).origin
        const client = platform === "ios-browser" ? "&client=ios-browser" : ""
        const session = await getStripe().billingPortal.sessions.create({
            customer: customerId,
            return_url: `${origin}/billing/done?status=portal${client}`,
        }, { timeout: 8_000, maxNetworkRetries: 1 })
        return NextResponse.json({ url: session.url })
    } catch (err) {
        console.warn("[billing-portal] failed", (err as { code?: string })?.code ?? "unknown")
        return NextResponse.json(
            { error: "Couldn't open your billing settings. Please try again." },
            { status: 500 }
        )
    }
}
