import { plaidFeatureError } from "@/lib/plaid-feature-access"
import { NextRequest, NextResponse } from "next/server"
import { CountryCode } from "plaid"
import { getPlaidClient, isPlaidConfigured } from "@/lib/plaid"
import { BankConnectionLimitError, BankConnectionOwnershipError, loadItems, type PlaidItem } from "@/lib/plaid-items"
import { linkBankForUser } from "@/lib/plaid-bank-link"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { readTransactionPages } from "@/lib/plaid-transaction-pages"
import { plaidTransferEvidence } from "@/lib/plaid-transfer-evidence"

export const maxDuration = 60

// Plaid requires a start date. This predates any Plaid Item's initial
// backfill, including legacy Items whose original link date is unknown.
const HISTORY_START = "1970-01-01"
const ITEMS_PER_BATCH = 3
const READ_TIMEOUT_MS = 50_000
const INSTITUTION_TIMEOUT_MS = 2_000

function institutionKey(item: PlaidItem) {
    return (item.institution ?? "Bank").trim().toLowerCase()
}

export interface BankTransaction {
    date: string
    name: string
    amount: number // Plaid convention: positive = money out (expense), negative = money in (income)
    category: string // Plaid personal_finance_category primary (e.g. FOOD_AND_DRINK)
    currency: string
    accountId: string
    transactionId: string
    pending: boolean
    reportedCurrency: string | null
    pendingTransactionId?: string
    detailedCategory?: string
    paymentReference?: string
    providerName?: string
}

/** One linked account, with the balance as of this read. */
export interface BankAccountBalance {
    accountId: string
    name: string
    mask: string | null
    type: string | null
    subtype: string | null
    institution?: string
    institutionCountryCode?: "US"
    /** Ledger balance. null when Plaid has none for the account type. */
    current: number | null
    /** Spendable now — differs from `current` by pending activity. */
    available: number | null
    currency: string
    reportedCurrency: string | null
}

async function readItem(item: PlaidItem, endDate: string, signal: AbortSignal) {
    try {
        const client = getPlaidClient()
        let institutionId: string | null | undefined
        const data = await readTransactionPages(async (offset, count) => {
            const response = await client.transactionsGet({
                access_token: item.accessToken,
                start_date: HISTORY_START,
                end_date: endDate,
                options: { count, offset },
            }, { signal })
            if (offset === 0 && response.data.item?.item_id === item.itemId) {
                institutionId = response.data.item.institution_id
            }
            return response.data
        })
        const hasNonUSD = (code: string | null | undefined) => !!code && code !== "USD"
        let institutionCountryCode: "US" | undefined
        if (institutionId && (data.accounts.some(account => hasNonUSD(account.balances.iso_currency_code))
            || data.transactions.some(transaction => !transaction.pending && hasNonUSD(transaction.iso_currency_code)))) {
            try {
                const { data: { institution } } = await client.institutionsGetById({
                    institution_id: institutionId,
                    country_codes: [CountryCode.Us],
                }, { signal: AbortSignal.any([signal, AbortSignal.timeout(INSTITUTION_TIMEOUT_MS)]) })
                // A lookup filtered to US is not itself country evidence.
                if (institution.institution_id === institutionId && institution.country_codes.length === 1
                    && institution.country_codes[0] === CountryCode.Us) {
                    institutionCountryCode = "US"
                }
            } catch {
                // Missing metadata excludes conversion without discarding the bank snapshot.
            }
        }
        return { item, data, institutionCountryCode } as const
    } catch (error) {
        const plaidError = error as { response?: { data?: { error_code?: string } } } | null
        return { item, code: plaidError?.response?.data?.error_code } as const
    }
}

// Stream the existing JSON object to avoid Vercel's buffered response limit.
// Start writing only after all Item reads have completed or failed.
function transactionResponse(
    transactions: BankTransaction[],
    metadata: { accounts: BankAccountBalance[]; asOf: string; staleInstitutions?: string[]; pendingInstitutions?: string[] },
) {
    function* chunks() {
        yield '{"transactions":['
        for (let start = 0; start < transactions.length; start += 250) {
            const rows = transactions.slice(start, start + 250).map(row => JSON.stringify(row))
            yield (start === 0 ? "" : ",") + rows.join(",")
        }
        yield "]," + JSON.stringify(metadata).slice(1)
    }
    const body = chunks()
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
        pull(controller) {
            const chunk = body.next()
            if (chunk.done) controller.close()
            else controller.enqueue(encoder.encode(chunk.value))
        },
    }), { headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" } })
}

/**
 * Transactions and balances for the caller's linked banks.
 *
 * Two ways in:
 *   · with `public_token` — a brand-new link. The token is exchanged and the
 *     resulting access_token is STORED (lib/plaid-items) so this connection
 *     can be re-read later.
 *   · with no body — refresh. Reads every stored item for this user.
 *
 * Balances ride along with the transaction pages. The snapshot includes
 * history currently held by Plaid, which can grow after Link while the
 * institution's initial backfill is still running.
 *
 * Auth is required now that tokens are persisted per user: the caller is
 * resolved from their Supabase token and never from anything they send.
 */
export async function POST(req: NextRequest) {
    // Leave time to return a usable error or finish a successful response
    // before the platform ends the invocation.
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
    if (!isPlaidConfigured()) {
        return NextResponse.json(
            { error: "Bank connection is not configured. Add PLAID_CLIENT_ID and PLAID_SECRET to your environment variables." },
            { status: 503 }
        )
    }

    const appUserId = await verifiedAppUserId(req)
    if (!appUserId) {
        return NextResponse.json({ error: "Sign in to connect a bank." }, { status: 401 })
    }

    const accessError = await plaidFeatureError(appUserId, "budgeting", req.headers)
    if (accessError) return accessError

    // No body at all is the refresh case, so a parse failure isn't an error.
    let body: { public_token?: string; institution?: string } = {}
    try {
        body = await req.json()
    } catch {
        body = {}
    }

    try {
        // A public_token means a new link: exchange it and keep the result, so
        // this institution can be read again without another trip through
        // Plaid Link.
        const linkedItemId = body.public_token
            ? await linkBankForUser(appUserId, body.public_token, body.institution ?? null, req.headers)
            : undefined

        const items = await loadItems(appUserId)
        if (items.length === 0) {
            return transactionResponse([], { accounts: [], asOf: new Date().toISOString() })
        }

        const asOf = new Date().toISOString()
        const endDate = asOf.slice(0, 10)
        const results: Awaited<ReturnType<typeof readItem>>[] = []
        for (let start = 0; start < items.length; start += ITEMS_PER_BATCH) {
            const batch = items.slice(start, start + ITEMS_PER_BATCH)
            results.push(...await Promise.all(batch.map(item => readItem(item, endDate, signal))))
        }

        const failures = results.filter(result => !result.data)
        const staleKeys = new Set(failures.map(({ item }) => institutionKey(item)))
        const staleInstitutions = new Set(failures.map(({ item }) => item.institution ?? "Bank"))
        const pendingInstitutions = new Set(failures.filter(({ code }) => code === "PRODUCT_NOT_READY")
            .map(({ item }) => item.institution ?? "Bank"))
        const warnings = {
            ...(staleInstitutions.size > 0 ? { staleInstitutions: [...staleInstitutions] } : {}),
            ...(pendingInstitutions.size > 0 ? { pendingInstitutions: [...pendingInstitutions] } : {}),
        }

        const allItemsPending = results.every(({ code }) => code === "PRODUCT_NOT_READY")
        const linkedItemPending = failures.some(({ item, code }) => item.itemId === linkedItemId && code === "PRODUCT_NOT_READY")
        if (allItemsPending || linkedItemPending) {
            return NextResponse.json({
                error: "Your bank is connected. Transactions are still syncing. Refresh again shortly.",
                code: "bank_transactions_pending",
                transactions: [],
                accounts: [],
                ...warnings,
            }, { status: 409, headers: { "Cache-Control": "private, no-store" } })
        }

        const transactions: BankTransaction[] = []
        const accounts: BankAccountBalance[] = []
        for (const { item, data, institutionCountryCode } of results) {
            // Installed clients replace snapshots by displayed institution
            // name. Withhold the whole group if an Item in it failed.
            if (!data || staleKeys.has(institutionKey(item))) continue

            for (const t of data.transactions) {
                transactions.push({
                    date: t.date,
                    name: t.merchant_name || t.name || "Transaction",
                    amount: t.amount,
                    category:
                        t.personal_finance_category?.primary ||
                        (Array.isArray(t.category) ? t.category[0] : "") ||
                        "OTHER",
                    currency: t.iso_currency_code || "USD",
                    accountId: t.account_id,
                    transactionId: t.transaction_id,
                    pending: t.pending,
                    reportedCurrency: t.iso_currency_code ?? null,
                    ...plaidTransferEvidence(t),
                })
            }

            // Balances come back on this same response — no second call.
            for (const a of data.accounts) {
                accounts.push({
                    accountId: a.account_id,
                    name: a.official_name || a.name || "Account",
                    mask: a.mask ?? null,
                    type: (a.type as string) ?? null,
                    subtype: (a.subtype as string) ?? null,
                    institution: item.institution ?? undefined,
                    institutionCountryCode,
                    current: a.balances?.current ?? null,
                    available: a.balances?.available ?? null,
                    currency: a.balances?.iso_currency_code || "USD",
                    reportedCurrency: a.balances?.iso_currency_code ?? null,
                })
            }
        }

        if (accounts.length === 0 && failures.length > 0) {
            const needsLogin = failures.every(({ code }) => code === "ITEM_LOGIN_REQUIRED")
            const error = needsLogin
                ? `Reconnect ${[...staleInstitutions].join(", ")} to refresh transactions.`
                : "Bank transactions couldn't be refreshed. Please try again."
            return NextResponse.json({
                error,
                transactions: [],
                accounts: [],
                ...warnings,
            }, { status: 502, headers: { "Cache-Control": "private, no-store" } })
        }
        return transactionResponse(transactions, { accounts, asOf, ...warnings })
    } catch (err: any) {
        if (err instanceof BankConnectionLimitError) {
            return NextResponse.json({
                error: err.message, code: "bank_connection_limit_reached", allowance: err.allowance,
            }, { status: 409 })
        }
        if (err instanceof BankConnectionOwnershipError) {
            return NextResponse.json({ error: err.message, code: "bank_owned_by_another_account" }, { status: 409 })
        }
        const message =
            err?.response?.data?.error_message || err?.message || "Failed to load transactions."
        return NextResponse.json({ error: message }, { status: 500 })
    }
}
