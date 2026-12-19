import { NextRequest, NextResponse } from "next/server"
import type Stripe from "stripe"
import { getStripe, getWebhookSecret, isStripeConfigured } from "@/lib/stripe"
import { currentSubscription, recordStripeSubscription } from "@/lib/stripe-subscription-sync"

// Signature verification needs the raw request body, and the stripe SDK needs
// Node APIs — keep this off the edge runtime.
export const runtime = "nodejs"

// The sole writer of billing_entitlements: Stripe tells us what happened and
// we mirror it. The app never grants itself a tier — it only reads the rows
// this route writes.
//
// Configure the endpoint in the Stripe Dashboard (or `stripe listen` locally)
// for: checkout.session.completed, customer.subscription.created,
// customer.subscription.updated, customer.subscription.deleted.
//
// Every event is applied by reading the subscription back from Stripe, so a
// late, duplicated or out-of-order delivery records Stripe's current state
// rather than the state at the time the event was sent.
export async function POST(req: NextRequest) {
    if (!isStripeConfigured) {
        return NextResponse.json({ error: "Stripe isn't configured." }, { status: 503 })
    }

    const signature = req.headers.get("stripe-signature")
    if (!signature) {
        return NextResponse.json({ error: "Missing stripe-signature header." }, { status: 400 })
    }

    let event: Stripe.Event
    try {
        const raw = await req.text()
        event = getStripe().webhooks.constructEvent(raw, signature, getWebhookSecret())
    } catch {
        return NextResponse.json({ error: "Invalid signature." }, { status: 400 })
    }

    try {
        switch (event.type) {
            case "checkout.session.completed": {
                const session = event.data.object as Stripe.Checkout.Session
                const appUserId = session.client_reference_id
                const subscriptionId =
                    typeof session.subscription === "string"
                        ? session.subscription
                        : session.subscription?.id
                if (!appUserId || !subscriptionId) break
                const observedAt = new Date()
                const current = await currentSubscription(subscriptionId)
                if (current) await recordStripeSubscription(current.sub, appUserId, observedAt)
                break
            }
            case "customer.subscription.created":
            case "customer.subscription.updated":
            case "customer.subscription.deleted": {
                const sub = event.data.object as Stripe.Subscription
                const observedAt = new Date()
                const current = await currentSubscription(sub.id)
                // A subscription Stripe no longer returns is gone: record the
                // event's own copy as canceled so the plan ends.
                if (current) await recordStripeSubscription(current.sub, null, observedAt)
                else await recordStripeSubscription(sub, null, observedAt, "canceled")
                break
            }
            default:
                // Not ours — acknowledge so Stripe stops retrying it.
                break
        }
        return NextResponse.json({ received: true })
    } catch (err) {
        // Non-2xx makes Stripe retry with backoff — right for transient DB
        // trouble, since recording current state is idempotent.
        console.error("[billing-webhook] failed to process", event.type, (err as { code?: string })?.code ?? "error")
        return NextResponse.json({ error: "Webhook processing failed." }, { status: 500 })
    }
}
