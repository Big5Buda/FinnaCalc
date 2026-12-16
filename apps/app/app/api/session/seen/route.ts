import { touchConnectionActivity } from "@/lib/connection-activity"
import { NextRequest, NextResponse } from "next/server"
import { verifiedAppUserId } from "@/lib/supabase-auth"

export const dynamic = "force-dynamic"

export async function POST(req: NextRequest) {
    const policyBody = req.json().catch(() => ({}))
    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) return new NextResponse(null, { status: 204 })

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) return new NextResponse(null, { status: 204 })

    const policy = await policyBody
    try { await touchConnectionActivity(appUserId, policy?.inactivityPolicyVersion === "annual-inactivity-60d-v1") }
    catch { return NextResponse.json({error: "Activity could not be recorded."}, {status:503}) }

    return new NextResponse(null, { status: 204 })
}
