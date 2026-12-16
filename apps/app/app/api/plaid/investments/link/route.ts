import { connectionLinkGuard } from "@/lib/connection-activity"
import { activePlaidEnvironment } from "@/lib/plaid"
import { linkInvestmentsForUser } from "@/lib/plaid-bank-link"
import {
    InvestmentConnectionLimitError, InvestmentConnectionOwnershipError, loadItems, PlaidStoreUnavailableError,
} from "@/lib/plaid-items"
import { investmentConnections, investmentsGuard } from "@/lib/plaid-investments-guard"
import { plaidJson, plaidUnavailable } from "@/lib/plaid-surfaces"

/**
 * Stores a new Investments Item from Plaid Link's public_token through the
 * same atomic admission as bank links: capped in one database transaction,
 * and a newly created Item that cannot be stored is removed at Plaid.
 * Off unless PLAID_INVESTMENTS_ENABLED=true.
 */
export const dynamic = "force-dynamic"

export async function POST(req: Request) {
    const guard = await investmentsGuard(req)
    if ("response" in guard) return guard.response
    const body = await req.json().catch(() => null) as { public_token?: unknown; institution?: unknown } | null
    if (typeof body?.public_token !== "string" || !body.public_token) {
        return plaidJson({ error: "public_token is required.", code: "invalid_request" }, 400)
    }
    const institution = typeof body.institution === "string" && body.institution.trim()
        ? body.institution.trim().slice(0, 200) : null
    const cleanupError = await connectionLinkGuard(guard.userId)
    if (cleanupError) return cleanupError
    try {
        const itemId = await linkInvestmentsForUser(guard.userId, body.public_token, institution, req.headers)
        const items = await loadItems(guard.userId, "investments")
        const { connections, allowance } = investmentConnections(guard.userId, items, req.headers)
        return plaidJson({ itemId, connections, allowance, environment: activePlaidEnvironment() })
    } catch (error) {
        if (error instanceof InvestmentConnectionLimitError) {
            return plaidJson({ error: error.message, code: "investment_connection_limit_reached", allowance: error.allowance }, 409)
        }
        if (error instanceof InvestmentConnectionOwnershipError) {
            return plaidJson({ error: error.message, code: "investment_owned_by_another_account" }, 409)
        }
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        const message = error instanceof Error && !(error as { response?: unknown }).response
            ? error.message : "The investment connection couldn't be completed. Please try again."
        return plaidJson({ error: message }, 500)
    }
}
