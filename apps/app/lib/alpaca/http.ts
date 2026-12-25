import {
    ALPACA_API_ORIGINS, ALPACA_TOKEN_URL,
    type AlpacaConfig, type AlpacaEnvironment, type DirectPaperCredential,
} from "./config"

/**
 * The only code that sends an Alpaca credential over the network.
 *
 * - The origin comes from ALPACA_API_ORIGINS by environment; a request path is
 *   built by this module's callers from fixed literals plus validated,
 *   percent-encoded components, and is checked again here.
 * - Live is read-only: any method other than GET throws before fetch is
 *   called, whatever the route or request body says.
 * - Redirects are refused (`redirect: "error"`), so a bearer token can never be
 *   forwarded to another host, and nothing is cached.
 * - Provider error bodies are never returned to callers; only the HTTP status
 *   and, for successful responses, the parsed JSON.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>
export type AlpacaRequestAuth = string | DirectPaperCredential

export type AlpacaResult =
    | { kind: "ok"; status: number; body: unknown }
    | { kind: "http"; status: number }
    | { kind: "network" }

export class AlpacaLiveWriteForbidden extends Error {
    constructor() { super("Live Alpaca access is read-only.") }
}

const TIMEOUT_MS = 10_000
const PATH = /^\/v2\/[A-Za-z0-9_\-./:%]+(?:\?[A-Za-z0-9_\-.=&%]+)?$/

export async function alpacaRequest(
    fetchImpl: FetchLike,
    environment: AlpacaEnvironment,
    method: "GET" | "POST",
    path: string,
    auth: AlpacaRequestAuth,
    body?: Record<string, unknown>,
): Promise<AlpacaResult> {
    if (environment === "live" && method !== "GET") throw new AlpacaLiveWriteForbidden()
    if (environment !== "paper" && typeof auth !== "string") {
        throw new Error("Direct Alpaca credentials are available only for Paper")
    }
    if (method === "GET" && body !== undefined) throw new Error("GET requests carry no body.")
    const origin = ALPACA_API_ORIGINS[environment]
    if (!origin || !PATH.test(path) || path.includes("..") || path.includes("//")) {
        throw new Error("Refusing an unexpected Alpaca path.")
    }
    const url = new URL(path, origin)
    if (url.origin !== origin) throw new Error("Refusing an unexpected Alpaca origin.")

    let response: Response
    try {
        response = await fetchImpl(url.toString(), {
            method,
            headers: {
                ...(typeof auth === "string" ? { Authorization: `Bearer ${auth}` } : {
                    "APCA-API-KEY-ID": auth.keyId,
                    "APCA-API-SECRET-KEY": auth.secret,
                }),
                Accept: "application/json",
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
    } catch {
        return { kind: "network" }
    }
    return readResult(response)
}

async function readResult(response: Response): Promise<AlpacaResult> {
    if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => undefined)
        return { kind: "http", status: response.status }
    }
    try {
        return { kind: "ok", status: response.status, body: await response.json() }
    } catch {
        // A 2xx we cannot read is not a success we can act on.
        return { kind: "network" }
    }
}

export interface AlpacaTokenGrant {
    accessToken: string
    scope: string
}

export type TokenExchangeResult =
    | { kind: "ok"; grant: AlpacaTokenGrant }
    | { kind: "failed" }

/** Exchanges an authorization code at the fixed token endpoint. */
export async function exchangeAuthorizationCode(
    fetchImpl: FetchLike,
    config: AlpacaConfig,
    code: string,
): Promise<TokenExchangeResult> {
    const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
    })
    let response: Response
    try {
        response = await fetchImpl(ALPACA_TOKEN_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            body: form.toString(),
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
    } catch {
        return { kind: "failed" }
    }
    const result = await readResult(response)
    if (result.kind !== "ok" || !result.body || typeof result.body !== "object") return { kind: "failed" }
    const raw = result.body as Record<string, unknown>
    const accessToken = raw.access_token
    const tokenType = raw.token_type
    const scope = raw.scope
    if (typeof accessToken !== "string" || accessToken.length === 0 || accessToken.length > 4096) return { kind: "failed" }
    if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") return { kind: "failed" }
    if (scope !== undefined && scope !== null && typeof scope !== "string") return { kind: "failed" }
    return { kind: "ok", grant: { accessToken, scope: typeof scope === "string" ? scope : "" } }
}

/**
 * Granted scope must match what was asked for. Paper must hold `trading`; no
 * environment may hold `account:write`; live may hold no write scope at all.
 * Unknown scopes fail closed.
 */
export function grantedScopeAllowed(environment: AlpacaEnvironment, scope: string): boolean {
    const scopes = scope.split(/\s+/).filter(Boolean)
    const allowed = environment === "paper" ? new Set(["trading", "data"]) : new Set(["data"])
    if (!scopes.every((s) => allowed.has(s))) return false
    return environment === "paper" ? scopes.includes("trading") : !scopes.includes("trading")
}
