import { Configuration, PlaidApi, PlaidEnvironments } from "plaid"

/**
 * Server-side Plaid client.
 *
 * Required environment variables:
 *   PLAID_CLIENT_ID  – from the Plaid dashboard (one id for every environment)
 *   PLAID_SECRET     – the secret for the environment PLAID_ENV names
 *   PLAID_ENV        – "sandbox" (default when unset) or "production"
 *
 * Optional, removal only:
 *   PLAID_SECRET_SANDBOX / PLAID_SECRET_PRODUCTION – the secret of the OTHER
 *   environment, so account deletion and inactivity cleanup can revoke Items
 *   that a different deployment created in the same store. Never used to read.
 *
 * Fails closed. A PLAID_ENV that is set but is not exactly one of the two
 * names (after trimming and lowercasing) leaves Plaid unconfigured rather than
 * quietly falling back to Sandbox: the old fallback is how a typo such as
 * "prod" would have sent production users to Sandbox with a production
 * secret. "development" is refused because Plaid retired that environment.
 *
 * In Sandbox, connect with username `user_good` / password `pass_good`
 * and pick an institution that supports Investments (e.g. "First Platypus Bank").
 */

export type PlaidEnvironment = "sandbox" | "production"
export const PLAID_ENVIRONMENTS: readonly PlaidEnvironment[] = ["sandbox", "production"]

export function isPlaidEnvironment(value: unknown): value is PlaidEnvironment {
    return value === "sandbox" || value === "production"
}

/** The environment this deployment reads and writes, or null when PLAID_ENV is invalid. */
export function activePlaidEnvironment(): PlaidEnvironment | null {
    const raw = process.env.PLAID_ENV
    if (raw === undefined || raw.trim() === "") return "sandbox"
    const value = raw.trim().toLowerCase()
    return isPlaidEnvironment(value) ? value : null
}

function secretFor(environment: PlaidEnvironment): string | null {
    const scoped = process.env[`PLAID_SECRET_${environment.toUpperCase()}`]?.trim() || null
    if (environment !== activePlaidEnvironment()) return scoped
    const primary = process.env.PLAID_SECRET?.trim() || null
    // Two different secrets for the same environment is a misconfiguration
    // nobody can resolve safely from here.
    if (primary && scoped && primary !== scoped) return null
    return primary ?? scoped
}

/** True when this deployment can call Plaid in `environment` (default: its own). */
export function isPlaidConfigured(environment?: PlaidEnvironment): boolean {
    const active = activePlaidEnvironment()
    if (!active || !process.env.PLAID_CLIENT_ID?.trim()) return false
    return secretFor(environment ?? active) !== null
}

const cached = new Map<PlaidEnvironment, PlaidApi>()

/**
 * A client for `environment`, defaulting to the deployment's own. Throws when
 * that environment is not configured; callers check isPlaidConfigured first
 * and answer 503 rather than reaching here.
 */
export function getPlaidClient(environment?: PlaidEnvironment): PlaidApi {
    const active = activePlaidEnvironment()
    const target = environment ?? active
    if (!target || !isPlaidConfigured(target)) throw new Error("Plaid is not configured for this environment.")
    const existing = cached.get(target)
    if (existing) return existing
    const configuration = new Configuration({
        basePath: PlaidEnvironments[target],
        baseOptions: {
            headers: {
                "PLAID-CLIENT-ID": process.env.PLAID_CLIENT_ID!.trim(),
                "PLAID-SECRET": secretFor(target)!,
            },
        },
    })
    const client = new PlaidApi(configuration)
    cached.set(target, client)
    return client
}

/** Plaid's error_code from an SDK (axios) error, or undefined. Never the message: it can echo request data. */
export function plaidErrorCode(error: unknown): string | undefined {
    const code = (error as { response?: { data?: { error_code?: unknown } } } | null)?.response?.data?.error_code
    return typeof code === "string" ? code : undefined
}
