import { activePlaidEnvironment } from "@/lib/plaid"
import { loadItems, PlaidStoreUnavailableError } from "@/lib/plaid-items"
import { activityWindow, readInvestmentsItem } from "@/lib/plaid-investments"
import { investmentConnections, investmentsGuard } from "@/lib/plaid-investments-guard"
import { plaidJson, plaidReady, plaidSurfaceEnabled, plaidUnavailable } from "@/lib/plaid-surfaces"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { plaidFeatureError } from "@/lib/plaid-feature-access"

/**
 * Read-only Investments for the caller's stored Investments Items.
 *
 *   GET  — the linked Items and the allowance. No Plaid call, no cost.
 *          Sign-in only, so disconnect stays reachable after the plan or
 *          the flag is off.
 *   POST — explicit read of holdings, securities and dated activity, live
 *          from Plaid. Nothing is stored and nothing can trade.
 *
 * Off unless PLAID_INVESTMENTS_ENABLED=true.
 * Contract: docs/plaid-production-api.md#investments-read-only
 */
export const dynamic = "force-dynamic"
export const maxDuration = 60
const READ_TIMEOUT_MS = 50_000

/**
 * Management listing: sign-in only, deliberately not behind the flag or the
 * plan, so a user whose plan lapsed or whose deployment switched the surface
 * off can still find and disconnect a live, billable Item. `linkAvailable`
 * says whether reading and linking are currently allowed.
 */
export async function GET(req: Request) {
    const notReady = plaidReady()
    if (notReady) return notReady
    const userId = await verifiedAppUserId(req)
    if (!userId) return plaidJson({ error: "Sign in to manage investment connections." }, 401)
    try {
        const items = await loadItems(userId, "investments")
        const linkAvailable = plaidSurfaceEnabled("investments") && !(await plaidFeatureError(userId, "investing", req.headers))
        return plaidJson({ environment: activePlaidEnvironment(), linkAvailable, ...investmentConnections(userId, items, req.headers) })
    } catch (error) {
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        return plaidJson({ error: "Investment connections couldn't be read." }, 500)
    }
}

export async function POST(req: Request) {
    const guard = await investmentsGuard(req)
    if ("response" in guard) return guard.response

    const text = await req.text().catch(() => "")
    let body: Record<string, unknown> = {}
    if (text.trim()) {
        try {
            const parsed = JSON.parse(text)
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error()
            body = parsed
        } catch {
            return plaidJson({ error: "Invalid investments request.", code: "invalid_request" }, 400)
        }
    }
    if (Object.keys(body).some((key) => !["itemId", "startDate", "endDate"].includes(key))
        || (body.itemId !== undefined && (typeof body.itemId !== "string" || !body.itemId))) {
        return plaidJson({ error: "Invalid investments request.", code: "invalid_request" }, 400)
    }
    const window = activityWindow(body.startDate, body.endDate)
    if (!window) {
        return plaidJson({ error: "Dates must be YYYY-MM-DD, not in the future, start on or before the end, and span at most 730 days.", code: "invalid_request" }, 400)
    }

    const environment = activePlaidEnvironment()
    const asOf = new Date().toISOString()
    try {
        const all = await loadItems(guard.userId, "investments")
        const items = typeof body.itemId === "string" ? all.filter((item) => item.itemId === body.itemId) : all
        if (typeof body.itemId === "string" && items.length === 0) {
            return plaidJson({ error: "That investment connection wasn't found.", code: "plaid_item_not_found" }, 404)
        }
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
        const results = []
        for (let start = 0; start < items.length; start += 3) {
            results.push(...await Promise.all(items.slice(start, start + 3).map((item) => readInvestmentsItem(item, window, signal))))
        }
        const partial = results.some((r) => r.holdingsStatus !== "ok" || r.activityStatus !== "ok")
        const responseBody = { asOf, environment, window, partial, items: results }
        const allFailed = results.length > 0 && results.every((r) =>
            ["failed", "login_required"].includes(r.holdingsStatus) && ["failed", "login_required"].includes(r.activityStatus))
        if (allFailed) {
            return plaidJson({ ...responseBody, error: "Investments couldn't be read. Please try again." }, 502)
        }
        return plaidJson(responseBody)
    } catch (error) {
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        return plaidJson({ error: "Investments couldn't be read. Please try again." }, 500)
    }
}
