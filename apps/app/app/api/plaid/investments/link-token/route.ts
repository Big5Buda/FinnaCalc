import { CountryCode, Products } from "plaid"
import { connectionLinkGuard } from "@/lib/connection-activity"
import { getPlaidClient } from "@/lib/plaid"
import { InvestmentConnectionLimitError, loadItems, PlaidStoreUnavailableError } from "@/lib/plaid-items"
import { investmentConnections, investmentsGuard } from "@/lib/plaid-investments-guard"
import { plaidJson, plaidUnavailable } from "@/lib/plaid-surfaces"

/**
 * Link token for a separate, read-only Investments Item.
 *
 * Body: { platform?: "ios", itemId?: string }.
 *
 * With `itemId` this is update-mode Link (reconnect): the Item must be one of
 * the caller's Investments Items in this environment, the token carries its
 * access_token and no products, and the allowance does not apply because no
 * new Item is created. The client must NOT exchange the public_token Link
 * returns on success; the stored Item keeps working with its existing token.
 *
 * iOS gets the same registered universal-link
 * redirect as bank OAuth (PLAID_IOS_REDIRECT_URI) when it is configured; web
 * omits redirect_uri and Plaid Link handles institution OAuth in its own
 * window. Off unless PLAID_INVESTMENTS_ENABLED=true.
 */
export const dynamic = "force-dynamic"
const PLAID_IOS_RETURN_URL = "https://app.finnacalc.com/plaid/ios-oauth"

export async function POST(req: Request) {
    const guard = await investmentsGuard(req)
    if ("response" in guard) return guard.response
    const body = await req.json().catch(() => null) as { platform?: unknown; itemId?: unknown } | null
    const isNativeIOS = body?.platform === "ios"
    if (body?.itemId !== undefined && (typeof body.itemId !== "string" || !body.itemId || body.itemId.length > 200)) {
        return plaidJson({ error: "Invalid reconnect request.", code: "invalid_request" }, 400)
    }
    const reconnectItemId = typeof body?.itemId === "string" ? body.itemId : null

    const cleanupError = await connectionLinkGuard(guard.userId)
    if (cleanupError) return cleanupError

    try {
        const items = await loadItems(guard.userId, "investments")
        const reconnect = reconnectItemId ? items.find((item) => item.itemId === reconnectItemId) : undefined
        if (reconnectItemId && !reconnect) {
            return plaidJson({ error: "That investment connection wasn't found.", code: "plaid_item_not_found" }, 404)
        }
        const { allowance, connected } = investmentConnections(guard.userId, items, req.headers)
        if (!reconnect && connected >= allowance) {
            return plaidJson({
                error: new InvestmentConnectionLimitError(allowance).message,
                code: "investment_connection_limit_reached", allowance, connected,
            }, 409)
        }
        const redirectURI = isNativeIOS ? process.env.PLAID_IOS_REDIRECT_URI?.trim() : undefined
        if (redirectURI && redirectURI !== PLAID_IOS_RETURN_URL) {
            return plaidJson({ error: "iOS sign-in is unavailable. Please try again later.", code: "plaid_unavailable" }, 503)
        }
        const response = await getPlaidClient().linkTokenCreate({
            user: { client_user_id: guard.userId },
            client_name: "FinnaCalc",
            // Update mode names the Item by its token and adds no products.
            ...(reconnect ? { access_token: reconnect.accessToken } : { products: [Products.Investments] }),
            country_codes: [CountryCode.Us],
            language: "en",
            ...(redirectURI ? { redirect_uri: redirectURI } : {}),
        })
        return plaidJson({ link_token: response.data.link_token, mode: reconnect ? "update" : "create" })
    } catch (error) {
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        return plaidJson({ error: "Investment sign-in couldn't be started. Please try again." }, 500)
    }
}
