import { randomUUID } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import {
    getStripe,
    isStripeConfigured,
    priceId,
    type BillingInterval,
    type PlanTier,
    BILLING_INTERVALS,
    PLAN_TIERS,
} from "@/lib/stripe"
import { entitlementIsActive, loadEntitlement, stripeStatusIsLive } from "@/lib/billing-entitlements"
import { loadActiveAppleGrants } from "@/lib/apple-entitlement-store"
import { tierAllows } from "@/lib/paid-feature-access"
import { extendCheckout, releaseCheckout, reserveCheckout, storeBillingCustomer } from "@/lib/billing-customers"
import { APPLE_SUBSCRIPTIONS_URL } from "@/lib/billing-account"
import { verifiedAppUserId } from "@/lib/supabase-auth"

export const runtime = "nodejs"

/** Lease length; every Stripe call below is bounded well inside it. */
const LEASE_SECONDS = 60
/** Per-call bound: one retry of an 8 s call stays under the lease. */
const STRIPE_CALL = { timeout: 8_000, maxNetworkRetries: 1 } as const

// Creates a Stripe Checkout session for one subscription tier and returns its
// URL. Nothing is granted here — the webhook (app/api/billing/webhook) and the
// account read record the entitlement from Stripe's own state once Stripe
// confirms payment, so a client can never claim a tier by calling this.
//
// Overlap protection, in order, before Stripe is asked to charge anything:
//   1. an active App Store plan on this account (legacy iOS purchases) —
//      a card subscription on top would bill twice for one plan;
//   2. a live Stripe subscription on file or on the account's customer in
//      Stripe right now (covers a webhook that has not arrived yet);
//   3. a per-account lease, so two concurrent requests cannot both pass 1–2;
//   4. every other open Checkout Session for the customer is expired FIRST,
//      then the customer's subscriptions are listed: a session that
//      completed meanwhile can no longer be open, so its subscription is in
//      that list. The lease is re-confirmed immediately before the new
//      session is created, so a slow request that outlived its lease cannot
//      race the request that took it over. Any truncated list fails closed.
export async function POST(req: NextRequest) {
    if (!isStripeConfigured) {
        return NextResponse.json(
            { error: "Subscriptions aren't configured. Add STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET.", code: "not_configured" },
            { status: 503 }
        )
    }
    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) {
        return NextResponse.json({ error: "Sign in to subscribe." }, { status: 401 })
    }

    let body: { tier?: unknown; interval?: unknown; platform?: unknown }
    try {
        const parsed: unknown = await req.json()
        if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
        body = parsed as typeof body
    } catch {
        return NextResponse.json({ error: "Invalid request body." }, { status: 400 })
    }
    const tier = body.tier as PlanTier
    const interval = (body.interval ?? "monthly") as BillingInterval
    const platform = typeof body.platform === "string" ? body.platform : undefined
    if (!PLAN_TIERS.includes(tier)) {
        return NextResponse.json({ error: "tier must be plus, trader or pro." }, { status: 400 })
    }
    if (!BILLING_INTERVALS.includes(interval)) {
        return NextResponse.json({ error: "interval must be monthly or annual." }, { status: 400 })
    }
    const price = priceId(tier, interval)
    if (!price) {
        return NextResponse.json(
            { error: "That plan isn't available yet. Add its STRIPE_PRICE_* environment variable.", code: "not_configured" },
            { status: 503 }
        )
    }

    // 1. Legacy App Store plan. Unknown is not "none": fail closed.
    try {
        const grants = await loadActiveAppleGrants(appUserId)
        if (grants.some((grant) => tierAllows(grant.tier, "budgeting") || tierAllows(grant.tier, "investing"))) {
            return NextResponse.json({
                code: "apple_subscription_active",
                manageURL: APPLE_SUBSCRIPTIONS_URL,
                error: "Your current FinnaCalc plan is billed through the App Store. Manage or cancel it in your App Store subscriptions; you can subscribe here after it ends.",
            }, { status: 409 })
        }
    } catch {
        return NextResponse.json({
            code: "entitlement_unavailable",
            error: "We couldn't check your existing plan, so checkout didn't start. Please try again shortly.",
        }, { status: 503 })
    }

    // 2a. Stripe plan already on file.
    let existing
    try {
        existing = await loadEntitlement(appUserId)
    } catch {
        return NextResponse.json({
            code: "entitlement_unavailable",
            error: "We couldn't check your existing plan, so checkout didn't start. Please try again shortly.",
        }, { status: 503 })
    }
    if (entitlementIsActive(existing) || stripeStatusIsLive(existing?.status)) {
        return NextResponse.json(
            { code: "stripe_subscription_active", error: "You already have a plan. Manage or change it from your plan settings." },
            { status: 409 }
        )
    }

    // 3. Lease.
    const token = randomUUID()
    let reservation
    try {
        reservation = await reserveCheckout(appUserId, token, LEASE_SECONDS)
    } catch (err) {
        console.warn("[billing-checkout] reservation unavailable", (err as { storeCode?: string })?.storeCode ?? "unknown")
        return NextResponse.json(
            { code: "not_configured", error: "Checkout isn't available right now. Please try again later." },
            { status: 503 }
        )
    }
    if (!reservation) {
        return NextResponse.json(
            { code: "checkout_in_progress", error: "A checkout for this account is already starting. Wait a moment, then try again." },
            { status: 409 }
        )
    }

    const alreadySubscribed = () => NextResponse.json(
        { code: "stripe_subscription_active", error: "You already have a plan. Manage or change it from your plan settings." },
        { status: 409 }
    )
    const inProgress = () => NextResponse.json(
        { code: "checkout_in_progress", error: "Another checkout for this account just finished or is finishing. Check your plan before trying again." },
        { status: 409 }
    )
    try {
        const stripe = getStripe()
        // One customer per account, created once (idempotently) and stored.
        let customerId = reservation.customerId ?? existing?.stripe_customer_id ?? null
        if (!customerId) {
            const customer = await stripe.customers.create(
                { metadata: { app_user_id: appUserId } },
                { idempotencyKey: `finnacalc-customer-${appUserId}`, ...STRIPE_CALL },
            )
            customerId = customer.id
        }
        if (!reservation.customerId) {
            const stored = await storeBillingCustomer(appUserId, token, customerId)
            if (!stored) return inProgress()
        }

        // 4a. Only the newest session may complete: close every open one.
        const open = await stripe.checkout.sessions.list({ customer: customerId, status: "open", limit: 100 }, STRIPE_CALL)
        if (open.has_more) return inProgress()
        for (const session of open.data) {
            try {
                await stripe.checkout.sessions.expire(session.id, {}, STRIPE_CALL)
            } catch {
                // It completed (or is completing) meanwhile; its subscription
                // is what the list below looks for on the next attempt.
                return inProgress()
            }
        }

        // 4b. Stripe's own current state for this customer, after no other
        // session can complete.
        const subscriptions = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 }, STRIPE_CALL)
        if (subscriptions.has_more || subscriptions.data.some((sub) => stripeStatusIsLive(sub.status))) {
            return alreadySubscribed()
        }

        // 4c. Still ours? Extend so the create below runs inside the lease.
        if (!await extendCheckout(appUserId, token, LEASE_SECONDS)) return inProgress()

        const origin = new URL(req.url).origin
        // `ios` is the older in-app web session that bounces to finnacalc://.
        // `ios-browser` is the default-browser flow: its return page never
        // redirects and never says the plan is active; the app re-reads the
        // account when it returns to the foreground.
        const client = platform === "ios" ? "&client=ios"
            : platform === "ios-browser" ? "&client=ios-browser" : ""
        const session = await stripe.checkout.sessions.create({
            mode: "subscription",
            customer: customerId,
            line_items: [{ price, quantity: 1 }],
            // Both identifiers so the webhook can attribute the purchase even
            // when only one of the checkout/subscription objects is at hand.
            client_reference_id: appUserId,
            subscription_data: { metadata: { app_user_id: appUserId } },
            allow_promotion_codes: true,
            // Stripe's minimum lifetime; a stale tab cannot complete later.
            expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
            success_url: `${origin}/billing/done?status=success${client}`,
            cancel_url: `${origin}/billing/done?status=cancel${client}`,
        }, { idempotencyKey: `finnacalc-checkout-${token}`, ...STRIPE_CALL })
        if (!session.url) throw new Error("Stripe didn't return a checkout link.")
        return NextResponse.json({ url: session.url })
    } catch (err) {
        // Stripe and storage messages can carry ids and internals; log only
        // the error code and answer with a fixed message.
        console.warn("[billing-checkout] failed", (err as { code?: string; storeCode?: string })?.code
            ?? (err as { storeCode?: string })?.storeCode ?? "unknown")
        return NextResponse.json(
            { error: "Couldn't start checkout. Please try again." },
            { status: 500 }
        )
    } finally {
        await releaseCheckout(appUserId, token).catch(() => {})
    }
}
