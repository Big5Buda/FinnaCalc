import { verifiedAppUserId } from "@/lib/supabase-auth"
import { plaidFeatureError } from "@/lib/plaid-feature-access"
import { activePlaidEnvironment, getPlaidClient } from "@/lib/plaid"
import { claimBalanceRefresh, loadItems, PlaidStoreUnavailableError, type PlaidItem } from "@/lib/plaid-items"
import { plaidJson, plaidReadStatus, plaidReady, plaidSurfaceDisabled, plaidUnavailable } from "@/lib/plaid-surfaces"

/**
 * Explicit real-time balance for the caller's Transactions Items.
 *
 * Every Item read here is a billable /accounts/balance/get, so the route
 * exists only for a user who asked for a live balance: nothing calls it on a
 * schedule, on launch or alongside the transactions refresh, whose cached
 * balances remain the default. A durable per-Item cooldown (claimed in the
 * database before the vendor call) keeps repeated taps and retries from
 * billing again. Off unless PLAID_REALTIME_BALANCE_ENABLED=true.
 *
 * Contract: docs/plaid-production-api.md#real-time-balance--post-apiplaidbalance
 */
export const dynamic = "force-dynamic"
export const maxDuration = 30

const READ_TIMEOUT_MS = 25_000
const DEFAULT_COOLDOWN_SECONDS = 300

function cooldownSeconds(): number {
    const raw = Number(process.env.PLAID_BALANCE_COOLDOWN_SECONDS)
    return Number.isSafeInteger(raw) && raw >= 60 && raw <= 86_400 ? raw : DEFAULT_COOLDOWN_SECONDS
}

interface BalanceRequest { itemId?: string; accountIds?: string[] }

function parseBody(raw: unknown): BalanceRequest | null {
    if (raw == null) return {}
    if (typeof raw !== "object" || Array.isArray(raw)) return null
    const body = raw as Record<string, unknown>
    // A mistyped selector must not widen a billable read to every Item.
    if (Object.keys(body).some((key) => key !== "itemId" && key !== "accountIds")) return null
    const out: BalanceRequest = {}
    if (body.itemId !== undefined) {
        if (typeof body.itemId !== "string" || !body.itemId || body.itemId.length > 200) return null
        out.itemId = body.itemId
    }
    if (body.accountIds !== undefined) {
        const ids = body.accountIds
        if (!out.itemId || !Array.isArray(ids) || ids.length === 0 || ids.length > 100
            || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return null
        out.accountIds = [...new Set(ids as string[])]
    }
    return out
}

async function readBalance(item: PlaidItem, accountIds: string[] | undefined, signal: AbortSignal) {
    try {
        const { data } = await getPlaidClient().accountsBalanceGet({
            access_token: item.accessToken,
            ...(accountIds ? { options: { account_ids: accountIds } } : {}),
        }, { signal })
        return { item, accounts: data.accounts } as const
    } catch (error) {
        return { item, failure: plaidReadStatus(error) } as const
    }
}

export async function POST(req: Request) {
    const disabled = plaidSurfaceDisabled("realtimeBalance")
    if (disabled) return disabled
    const notReady = plaidReady()
    if (notReady) return notReady

    const userId = await verifiedAppUserId(req)
    const accessError = await plaidFeatureError(userId, "budgeting", req.headers)
    if (accessError) return accessError

    const text = await req.text().catch(() => "")
    let raw: unknown = {}
    if (text.trim()) {
        try { raw = JSON.parse(text) } catch { raw = undefined }
    }
    const request = raw === undefined ? null : parseBody(raw)
    if (!request) return plaidJson({ error: "Invalid balance request.", code: "invalid_request" }, 400)

    const environment = activePlaidEnvironment()!
    const asOf = new Date().toISOString()
    try {
        const all = await loadItems(userId!, "transactions")
        const items = request.itemId ? all.filter((item) => item.itemId === request.itemId) : all
        if (request.itemId && items.length === 0) {
            return plaidJson({ error: "That bank connection wasn't found.", code: "plaid_item_not_found" }, 404)
        }
        if (items.length === 0) return plaidJson({ asOf, environment, partial: false, accounts: [], items: [] })

        const cooldown = cooldownSeconds()
        const claimed = await claimBalanceRefresh(userId!, items.map((item) => item.itemId), cooldown)
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
        const results = await Promise.all(items.map((item) => claimed.has(item.itemId)
            ? readBalance(item, request.accountIds, signal)
            : Promise.resolve({ item, failure: { status: "cooldown" as const } })))

        const accounts = []
        const itemStatuses = []
        for (const result of results) {
            const { item } = result
            if ("accounts" in result && result.accounts) {
                for (const a of result.accounts) {
                    accounts.push({
                        itemId: item.itemId,
                        institution: item.institution,
                        accountId: a.account_id,
                        name: a.official_name || a.name || null,
                        mask: a.mask ?? null,
                        type: (a.type as string | undefined) ?? null,
                        subtype: (a.subtype as string | null | undefined) ?? null,
                        current: a.balances?.current ?? null,
                        available: a.balances?.available ?? null,
                        limit: a.balances?.limit ?? null,
                        currency: a.balances?.iso_currency_code ?? null,
                        unofficialCurrency: a.balances?.unofficial_currency_code ?? null,
                        lastUpdatedAt: a.balances?.last_updated_datetime ?? null,
                    })
                }
                itemStatuses.push({ itemId: item.itemId, institution: item.institution, status: "ok", accountCount: result.accounts.length })
            } else if ("failure" in result) {
                const failure = result.failure
                itemStatuses.push({
                    itemId: item.itemId, institution: item.institution, status: failure.status,
                    ...("code" in failure && failure.code ? { code: failure.code } : {}),
                    ...(failure.status === "cooldown" ? { retryAfterSeconds: cooldown } : {}),
                    accountCount: 0,
                })
            }
        }
        const okCount = itemStatuses.filter((item) => item.status === "ok").length
        const body = { asOf, environment, partial: okCount < itemStatuses.length, accounts, items: itemStatuses }
        if (okCount === 0) {
            const coolingOnly = itemStatuses.every((item) => item.status === "cooldown")
            return plaidJson({
                ...body,
                error: coolingOnly
                    ? "Live balances were refreshed moments ago. Try again in a few minutes."
                    : "Live balances couldn't be read. Your last synced balances are unchanged.",
                ...(coolingOnly ? { code: "plaid_balance_cooldown", retryAfterSeconds: cooldown } : {}),
            }, coolingOnly ? 429 : 502)
        }
        return plaidJson(body)
    } catch (error) {
        if (error instanceof PlaidStoreUnavailableError) return plaidUnavailable()
        return plaidJson({ error: "Live balances couldn't be read. Please try again." }, 500)
    }
}
