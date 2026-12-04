import { developerBankingAccess, developerInvestingAccess, developerPreviewTier } from "./developer-access"
import { paidFeatureError, type PaidFeature } from "./paid-feature-access"

/** Scoped to authenticated Plaid routes. Developer access creates no billing grant. */
export async function plaidFeatureError(userId: string | null, feature: PaidFeature, headers?: Headers): Promise<Response | null> {
    if (!developerPreviewTier(userId, headers)
        && (developerBankingAccess(userId) || (feature === "investing" && developerInvestingAccess(userId)))) return null
    const denial = await paidFeatureError(userId, feature, headers)
    if (denial?.status !== 403) return denial
    const body = await denial.json()
    return Response.json({ ...body, code: "plaid_plan_required" }, { status: 403 })
}
