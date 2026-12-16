import { createHash } from "node:crypto"
import { activityAdmin } from "./connection-activity"
import { loadActiveAppleGrants } from "./apple-entitlement-store"
import { loadEntitlement, entitlementIsActive } from "./billing-entitlements"
import { developerAIAccess, developerInvestingAccess } from "./developer-access"
import { inactivityPlan, type InactivityGrant } from "./connection-inactivity-policy"
import { type CleanupIO, type CleanupTarget, type CleanupClaim } from "./annual-inactivity-runner"
import { loadAllItems, type PlaidItem } from "./plaid-items"
import { getPlaidClient, isPlaidConfigured, isPlaidEnvironment, type PlaidEnvironment } from "./plaid"

export async function verifiedInactivityPlan(user: string) {
    const developer = developerAIAccess(user) || developerInvestingAccess(user)
    if (developer) return "retain" as const
    const [apple, stripe] = await Promise.allSettled([loadActiveAppleGrants(user), loadEntitlement(user)])
    if (apple.status !== "fulfilled" || stripe.status !== "fulfilled") return "retain" as const
    const grants: InactivityGrant[] = apple.value.map(g => ({tier: g.tier,
        interval: /\.(plus|trader|pro)\.annual$/.test(g.productId) ? "annual" : /\.(plus|trader|pro)\.monthly$/.test(g.productId) ? "monthly" : null}))
    if (stripe.value && entitlementIsActive(stripe.value)) {
        const end = Date.parse(stripe.value.current_period_end ?? "")
        if (!Number.isFinite(end)) return "retain" as const
        if (end > Date.now()) grants.push({tier: stripe.value.tier, interval: stripe.value.billing_interval})
    }
    return inactivityPlan(grants, true, false)
}
const admin = () => activityAdmin()
/**
 * Items this deployment can revoke: every product, in any environment whose
 * secret it holds. Others (another environment's Items without its secret,
 * unknown legacy rows) are left to the deployment that owns them rather than
 * counted as failures that would hold the user's cleanup open forever.
 */
async function removableItems(user: string): Promise<PlaidItem[]> {
    return (await loadAllItems(user)).filter(item => isPlaidEnvironment(item.environment) && isPlaidConfigured(item.environment))
}
async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const {data,error} = await admin().rpc(name,args)
    if(error) throw new Error("Cleanup storage unavailable")
    return data as T
}
function args(c: CleanupClaim) {return {p_receipt_id:c.receipt,p_claim_token:c.token}}
export const annualCleanupIO: CleanupIO = {
    plan: verifiedInactivityPlan,
    async claim(user, cutoff) {
        const rows = await rpc<{receipt_id:string;claim_token:string}[]>("claim_inactive_connection_cleanup", {p_user_id:user,p_cutoff:cutoff,p_lease_seconds:300})
        return rows[0] ? {receipt:rows[0].receipt_id,token:rows[0].claim_token} : null
    },
    async targets(user) {
        const banks = await removableItems(user)
        const targets: CleanupTarget[] = banks.map(item=>({key:"bank:"+item.itemId,kind:"bank",identity:{itemId:item.itemId,institution:item.institution??"",tokenHash:createHash("sha256").update(item.accessToken).digest("hex")}}))
        return targets
    },
    canRemove: c=>rpc<boolean>("inactive_cleanup_can_remove",args(c)),
    async confirmed(c,t) {
        const {data,error} = await admin().from("connection_cleanup_removals").select("target_key").eq("receipt_id",c.receipt).eq("target_key",t.key).maybeSingle()
        if(error) throw error
        return data!=null
    },
    async removeVendor(user,t) {
        if(t.kind==="bank") {
            const item=(await loadAllItems(user)).find(x=>x.itemId===t.identity.itemId)
            if(!item || createHash("sha256").update(item.accessToken).digest("hex")!==t.identity.tokenHash) throw new Error("Connection changed") // do not claim a vendor removal
            if(!isPlaidEnvironment(item.environment) || !isPlaidConfigured(item.environment)) throw new Error("Bank provider unavailable")
            try {await getPlaidClient(item.environment as PlaidEnvironment).itemRemove({access_token:item.accessToken})}
            catch(e:any) {if(!["ITEM_NOT_FOUND","INVALID_ACCESS_TOKEN"].includes(e?.response?.data?.error_code)) throw new Error("Bank removal unavailable")}
        } else {
            throw new Error("Unsupported connection type")
        }
    },
    async record(c,t) {
        if(!await rpc<boolean>("record_inactive_connection_removal",{...args(c),p_kind:t.kind,p_target_key:t.key,p_identity:t.identity})) throw new Error("Cleanup lease changed")
    },
    async removeLocal(user,t) {
        if(t.kind==="bank") {
            await rpc("remove_cleaned_bank_item",{p_user_id:user,p_item_id:t.identity.itemId,p_token_hash:t.identity.tokenHash})
        } else throw new Error("Unsupported connection type")
    },
    async markLocal(c,t) {await rpc("finish_inactive_connection_local",{...args(c),p_target_key:t.key})},
    async finish(c,failed) {await rpc("finish_inactive_connection_cleanup",{...args(c),p_failed:failed,p_error_code:failed?"removal_retry_required":null})},
}
/** Finish only local bookkeeping of ALREADY confirmed vendor removals, even if
 * the owner returned meanwhile. Never performs another vendor mutation. */
export async function repairConfirmedCleanup(user?: string): Promise<void> {
    let query=admin().from("connection_cleanup_removals").select("receipt_id,target_key,kind,identity,user_id").eq("kind","bank").eq("local_deleted",false).limit(100)
    if(user) query=query.eq("user_id",user)
    const {data,error}=await query
    if(error) throw new Error("Cleanup storage unavailable")
    for(const row of data??[]) {
        try {
            await annualCleanupIO.removeLocal(row.user_id,{key:row.target_key,kind:row.kind,identity:row.identity})
            const {error}=await admin().from("connection_cleanup_removals").update({local_deleted:true}).eq("receipt_id",row.receipt_id).eq("target_key",row.target_key)
            if(error) throw error
        } catch { /* retain journal and retry next cron; no secrets in logs */ }
    }
}
