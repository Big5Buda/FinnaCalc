import { NextResponse } from "next/server"
import { loadPlanPrices } from "@/lib/billing-prices"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Public: the configured Stripe prices, exactly as Stripe holds them, so the
// app can show what Checkout will charge without shipping its own amounts.
// A plan whose price cannot be read is omitted, never estimated.
export async function GET() {
    return NextResponse.json({ prices: await loadPlanPrices() }, {
        headers: { "Cache-Control": "public, max-age=60, s-maxage=300" },
    })
}
