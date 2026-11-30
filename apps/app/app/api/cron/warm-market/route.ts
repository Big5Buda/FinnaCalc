import { timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { warmReferencePages } from "@/lib/market-provider/production"
import { marketError } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
    const expected = Buffer.from("Bearer " + (process.env.CRON_SECRET ?? ""))
    const supplied = Buffer.from(request.headers.get("authorization") ?? "")
    if (!process.env.CRON_SECRET || supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
        return NextResponse.json({ error: "Unauthorized." }, { status: 401 })
    }
    const page = request.nextUrl.searchParams.get("page") ?? "0"
    if (!/^\d{1,2}$/.test(page) || Number(page) > 63) return NextResponse.json({ error: "Invalid page." }, { status: 400 })
    try { return NextResponse.json(await warmReferencePages(Number(page)), { headers: { "Cache-Control": "no-store" } }) }
    catch (error) { return marketError(error, "Reference warming is unavailable.") }
}
