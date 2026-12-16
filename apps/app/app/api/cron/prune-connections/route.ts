import { NextRequest, NextResponse } from "next/server"
import { activityAdmin, missingActivityMigration } from "@/lib/connection-activity"
import { annualCleanupIO, repairConfirmedCleanup } from "@/lib/connection-inactivity"
import { runAnnualCleanup } from "@/lib/annual-inactivity-runner"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function GET(req: NextRequest) {
    const secret=process.env.CRON_SECRET
    if(!secret || req.headers.get("authorization")!==`Bearer ${secret}`) return NextResponse.json({error:"Not authorised."},{status:401})
    let db: ReturnType<typeof activityAdmin>
    try {db=activityAdmin()} catch {return NextResponse.json({error:"Not configured."},{status:503})}
    const now=Date.now(), annualCutoff=new Date(now-60*86400000).toISOString()
    let annualProcessed=0, errors=0, annualSkipped="disabled"
    if(process.env.FINNACALC_ANNUAL_INACTIVITY_CLEANUP_ENABLED==="true") {
        await db.rpc("settle_expired_connection_cleanup",{p_user_id:null})
        const {data,error}=await db.from("app_activity").select("user_id").eq("annual_policy_acknowledged",true).lte("last_seen_at",annualCutoff).order("cleanup_checked_at",{ascending:true,nullsFirst:true}).limit(100)
        if(error) {
            annualSkipped=missingActivityMigration(error)?"migration_required":"storage_unavailable"
            errors+=missingActivityMigration(error)?0:1
        } else {
            annualSkipped=""
            try {await repairConfirmedCleanup()} catch {errors++}
            for(const row of data??[]) {
                if(Date.now()-now>45000) break // bounded cron, leave untouched work for next day
                await db.from("app_activity").update({cleanup_checked_at:new Date().toISOString()}).eq("user_id",row.user_id)
                try {await runAnnualCleanup(row.user_id,annualCutoff,annualCleanupIO);annualProcessed++} catch {errors++}
            }
        }
    }
    return NextResponse.json({annualDormantDays:60,annualProcessed,annualSkipped,errors})
}
