import { verifiedAppUserId } from "./supabase-auth"
import { plaidFeatureError } from "./plaid-feature-access"
import { plaidReady, plaidSurfaceDisabled } from "./plaid-surfaces"
import { investmentConnectionAllowance } from "./bank-allowance"
import type { PlaidItem } from "./plaid-items"

/** Flag, configuration, then auth and the Investing plan. Returns the user or the response to send. */
export async function investmentsGuard(req: Request): Promise<{ userId: string } | { response: Response }> {
    const disabled = plaidSurfaceDisabled("investments")
    if (disabled) return { response: disabled }
    const notReady = plaidReady()
    if (notReady) return { response: notReady }
    const userId = await verifiedAppUserId(req)
    const accessError = await plaidFeatureError(userId, "investing", req.headers)
    if (accessError) return { response: accessError }
    return { userId: userId! }
}

export function investmentConnections(userId: string, items: PlaidItem[], headers: Headers) {
    return {
        connections: items.map((item) => ({ itemId: item.itemId, institution: item.institution, linkedAt: item.linkedAt ?? null })),
        allowance: investmentConnectionAllowance(userId, headers),
        connected: items.length,
    }
}
