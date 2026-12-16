import { activePlaidEnvironment, isPlaidConfigured, plaidErrorCode } from "./plaid"

/**
 * Opt-in Plaid surfaces. Both stay off until a deployment sets its flag to
 * exactly "true", so a build carrying the routes changes nothing for
 * installed clients and bills nothing until the rollout is intended.
 */
export type PlaidSurface = "realtimeBalance" | "investments"

const FLAGS: Record<PlaidSurface, string> = {
    realtimeBalance: "PLAID_REALTIME_BALANCE_ENABLED",
    investments: "PLAID_INVESTMENTS_ENABLED",
}

export const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" } as const

export function plaidSurfaceEnabled(surface: PlaidSurface): boolean {
    return process.env[FLAGS[surface]]?.trim() === "true"
}

/** Non-billable availability for clients deciding whether to show an entry point. */
export function plaidCapabilities() {
    const configured = isPlaidConfigured()
    return {
        realtimeBalance: configured && plaidSurfaceEnabled("realtimeBalance"),
        investments: configured && plaidSurfaceEnabled("investments"),
    }
}

export function plaidJson(body: unknown, status = 200) {
    return Response.json(body, { status, headers: PRIVATE_HEADERS })
}

export function plaidSurfaceDisabled(surface: PlaidSurface): Response | null {
    if (plaidSurfaceEnabled(surface)) return null
    return plaidJson({ error: "This feature isn't available yet.", code: "plaid_feature_disabled" }, 404)
}

/** Unconfigured, invalid PLAID_ENV, or the store migration is missing. */
export function plaidUnavailable(): Response {
    return plaidJson({ error: "Bank connections are temporarily unavailable.", code: "plaid_unavailable" }, 503)
}

export function plaidReady(): Response | null {
    return isPlaidConfigured() && activePlaidEnvironment() ? null : plaidUnavailable()
}

/** Plaid's errors grouped into the statuses the contract names. */
export function plaidReadStatus(error: unknown): { status: "pending" | "login_required" | "rate_limited" | "unavailable" | "failed"; code?: string } {
    const code = plaidErrorCode(error)
    if (code === "PRODUCT_NOT_READY") return { status: "pending", code }
    if (code === "ITEM_LOGIN_REQUIRED" || code === "ACCESS_NOT_GRANTED") return { status: "login_required", code }
    const type = (error as { response?: { data?: { error_type?: unknown } } } | null)?.response?.data?.error_type
    if (code === "BALANCE_LIMIT" || type === "RATE_LIMIT_EXCEEDED") return { status: "rate_limited", code }
    if (code === "LAST_UPDATED_DATETIME_OUT_OF_RANGE" || code === "INSTITUTION_DOWN" || code === "INSTITUTION_NOT_RESPONDING"
        || code === "INSTITUTION_NO_LONGER_SUPPORTED" || code === "PRODUCTS_NOT_SUPPORTED") return { status: "unavailable", code }
    return code ? { status: "failed", code } : { status: "failed" }
}
