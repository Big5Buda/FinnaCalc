import {
    ALPACA_APP_CALLBACK, ALPACA_ATTEMPT_TTL_SECONDS, ALPACA_AUTHORIZE_URL, ALPACA_REQUESTED_SCOPE,
    isAlpacaEnvironment,
} from "./config"
import { codePurpose, decryptSecret, encryptSecret, sha256Hex, tokenPurpose } from "./crypto"
import {
    failure, json, NOT_AUTHENTICATED, NOT_CONFIGURED, redirect, STORE_UNAVAILABLE,
    type AlpacaDeps,
} from "./deps"
import { alpacaRequest, exchangeAuthorizationCode, grantedScopeAllowed } from "./http"
import { parseAccount } from "./normalize"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const STATE = /^[A-Za-z0-9_-]{43}$/
const CODE = /^[A-Za-z0-9._~+/=-]{1,512}$/

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
    try {
        const body: unknown = await req.json()
        return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null
    } catch {
        return null
    }
}

/**
 * POST /api/alpaca/connect/start  {environment: "paper" | "live"}
 *   200 {authorizationUrl, attemptId, environment, expiresAt}
 *
 * Paper asks for `trading` only; live asks for no scope (read-only). The
 * state is 256 random bits, single use, valid for ten minutes, stored only as
 * a hash, and bound to the verified caller. Starting again supersedes every
 * unfinished earlier attempt for that environment.
 */
export async function startConnect(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    const body = await readJson(req)
    const environment = body?.environment
    if (!isAlpacaEnvironment(environment) || (deps.paperTestOwner && environment !== "paper")) {
        return failure(400, "invalid_environment", "Choose an available Alpaca environment.")
    }

    const attemptId = deps.newId()
    const state = deps.newState()
    if (!UUID.test(attemptId) || !STATE.test(state)) return STORE_UNAVAILABLE()
    try {
        await deps.store.beginAttempt({
            attemptId, userId, environment, stateHash: sha256Hex(state), ttlSeconds: ALPACA_ATTEMPT_TTL_SECONDS,
        })
    } catch {
        return STORE_UNAVAILABLE()
    }

    const url = new URL(ALPACA_AUTHORIZE_URL)
    url.searchParams.set("response_type", "code")
    url.searchParams.set("client_id", deps.config.clientId)
    url.searchParams.set("redirect_uri", deps.config.redirectUri)
    url.searchParams.set("state", state)
    url.searchParams.set("env", environment)
    const scope = ALPACA_REQUESTED_SCOPE[environment]
    if (scope) url.searchParams.set("scope", scope)
    return json({
        authorizationUrl: url.toString(),
        attemptId,
        environment,
        expiresAt: new Date(Date.now() + ALPACA_ATTEMPT_TTL_SECONDS * 1000).toISOString(),
    })
}

function appCallback(params: Record<string, string>): Response {
    const url = new URL(ALPACA_APP_CALLBACK)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return redirect(url.toString())
}

/**
 * GET /api/alpaca/connect/callback?code&state | ?error&state  (from Alpaca)
 *   303 → finnacalc://alpaca-connect?attemptId=<uuid>
 *   303 → finnacalc://alpaca-connect?error=invalid_request|unavailable
 *
 * Makes no provider call. It claims the attempt by state (single use),
 * records a denial, or stores the authorization code encrypted under the
 * attempt for the authenticated finish to exchange. The redirect carries only
 * the opaque attempt id: never the code, state or any token.
 */
export async function connectCallback(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return appCallback({ error: "unavailable" })
    const params = new URL(req.url).searchParams
    const state = params.get("state") ?? ""
    if (!STATE.test(state)) return appCallback({ error: "invalid_request" })

    let claim
    try {
        claim = await deps.store.claimCallback(sha256Hex(state))
    } catch {
        return appCallback({ error: "unavailable" })
    }
    if (!claim || (deps.paperTestOwner && (claim.userId.toLowerCase() !== deps.paperTestOwner
        || claim.environment !== "paper"))) return appCallback({ error: "invalid_request" })
    // Expired or replayed: nothing is recorded; finish reports the real state.
    if (claim.outcome !== "claimed") return appCallback({ attemptId: claim.attemptId })

    const providerError = params.get("error")
    const code = params.get("code") ?? ""
    let result: Parameters<NonNullable<AlpacaDeps["store"]>["completeCallback"]>[1]
    if (providerError !== null) {
        result = { status: "denied", failureCode: providerError === "access_denied" ? "access_denied" : "provider_error" }
    } else if (!CODE.test(code)) {
        result = { status: "failed", failureCode: "invalid_callback" }
    } else {
        result = { status: "authorized", codeCiphertext: encryptSecret(deps.config.encryptionKey, codePurpose(claim.attemptId), code) }
    }
    try {
        await deps.store.completeCallback(claim.attemptId, result)
    } catch {
        return appCallback({ error: "unavailable" })
    }
    return appCallback({ attemptId: claim.attemptId })
}

const FINISH_STATES: Record<string, { status: number; error: string; message: string }> = {
    pending: { status: 409, error: "attempt_pending", message: "Alpaca hasn't finished authorizing yet. Try again in a moment." },
    denied: { status: 409, error: "authorization_denied", message: "Access wasn't granted at Alpaca. Nothing was connected." },
    failed: { status: 409, error: "connect_failed", message: "Alpaca couldn't be connected. Start again." },
    expired: { status: 410, error: "attempt_expired", message: "This connection attempt expired. Start again." },
    superseded: { status: 409, error: "attempt_superseded", message: "A newer connection attempt replaced this one." },
    canceled: { status: 409, error: "attempt_canceled", message: "This connection attempt was canceled by a disconnect." },
    not_found: { status: 404, error: "attempt_not_found", message: "This connection attempt doesn't exist." },
}

function finishFailure(state: string, environment: string | null, failureCode: string | null = null): Response {
    const known = FINISH_STATES[state] ?? FINISH_STATES.failed
    return failure(known.status, known.error, known.message, {
        state: FINISH_STATES[state] ? state : "failed",
        environment,
        retryable: state === "pending",
        ...(failureCode ? { reason: failureCode } : {}),
    }, state === "pending" ? { "Retry-After": "2" } : {})
}

/**
 * POST /api/alpaca/connect/finish  {attemptId}
 *   200 {state: "connected", environment, accountId, accountNumber}
 *   409/410/404 {error, message, state, environment, retryable, reason?}
 *
 * Bound to the verified caller who started the attempt. Takes the stored code
 * (single use), exchanges it at the fixed token endpoint, checks the granted
 * scope, verifies the account at the environment's fixed API origin, and only
 * then stores the encrypted token, atomically, unless a newer attempt or a
 * disconnect intervened. Retrying after success returns the same connection.
 */
export async function finishConnect(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    const body = await readJson(req)
    const attemptId = typeof body?.attemptId === "string" ? body.attemptId.toLowerCase() : ""
    if (!UUID.test(attemptId)) return failure(400, "invalid_attempt", "attemptId must be the id returned by start.")

    let begin
    try {
        begin = await deps.store.beginRedeem(attemptId, userId)
    } catch {
        return STORE_UNAVAILABLE()
    }
    if (deps.paperTestOwner && begin.environment !== null && begin.environment !== "paper") {
        return finishFailure("not_found", null)
    }
    if (begin.outcome === "connected") {
        return json({ state: "connected", environment: begin.environment, accountId: begin.accountId, accountNumber: begin.accountNumber })
    }
    if (begin.outcome !== "exchange") return finishFailure(begin.outcome, begin.environment, begin.failureCode)
    const environment = begin.environment
    if (!environment || !begin.codeCiphertext) return finishFailure("failed", environment)

    const fail = async (code: string) => {
        try { await deps.store!.failRedeem(attemptId, userId, code) } catch { /* attempt expires on its own */ }
        return finishFailure("failed", environment, code)
    }
    const code = decryptSecret(deps.config.encryptionKey, codePurpose(attemptId), begin.codeCiphertext)
    if (!code) return fail("code_unreadable")
    const exchange = await exchangeAuthorizationCode(deps.fetch, deps.config, code)
    if (exchange.kind !== "ok") return fail("token_exchange_failed")
    if (!grantedScopeAllowed(environment, exchange.grant.scope)) return fail("scope_mismatch")

    const verify = await alpacaRequest(deps.fetch, environment, "GET", "/v2/account", exchange.grant.accessToken)
    const account = verify.kind === "ok" ? parseAccount(verify.body) : null
    if (!account) return fail("account_verification_failed")

    let outcome
    try {
        outcome = await deps.store.finishRedeem(attemptId, userId, {
            tokenCiphertext: encryptSecret(deps.config.encryptionKey, tokenPurpose(userId, environment), exchange.grant.accessToken),
            scope: exchange.grant.scope,
            accountId: account.id,
            accountNumber: account.accountNumber,
        })
    } catch {
        return STORE_UNAVAILABLE()
    }
    if (outcome !== "connected") return finishFailure(outcome, environment)
    return json({ state: "connected", environment, accountId: account.id, accountNumber: account.accountNumber })
}
