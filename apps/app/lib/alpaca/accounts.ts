import { ALPACA_ENVIRONMENTS, DIRECT_PAPER_CREDENTIAL, type AlpacaEnvironment } from "./config"
import { decryptSecret, tokenPurpose } from "./crypto"
import {
    json, NOT_AUTHENTICATED, NOT_CONFIGURED, NOT_LINKED, PROVIDER_UNAVAILABLE,
    RECONNECT_REQUIRED, STORE_UNAVAILABLE, type AlpacaDeps,
} from "./deps"
import { alpacaRequest, type AlpacaRequestAuth, type AlpacaResult } from "./http"
import { parseAccount, parseNoShorting, parsePositions, type ProviderAccount } from "./normalize"
import type { ConnectionMark, StoredConnection } from "./store"

export interface ReadyConnection {
    connection: StoredConnection
    auth: AlpacaRequestAuth
}

function connectionAuth(deps: AlpacaDeps, userId: string, connection: StoredConnection): AlpacaRequestAuth | null {
    if (connection.scope === DIRECT_PAPER_CREDENTIAL) {
        return userId === deps.paperTestOwner && connection.environment === "paper"
            && connection.accountId === deps.directPaper?.accountId && connection.tokenCiphertext === DIRECT_PAPER_CREDENTIAL
            ? deps.directPaper : null
    }
    return decryptSecret(deps.config!.encryptionKey, tokenPurpose(userId, connection.environment), connection.tokenCiphertext)
}

/** Best effort: a failed bookkeeping write never fails the read it describes. */
export async function markConnection(deps: AlpacaDeps, userId: string, connection: StoredConnection, mark: ConnectionMark) {
    try {
        await deps.store!.markConnection(userId, connection.environment, connection.attemptId, mark)
    } catch {
        /* next read records it */
    }
}

/** 401/403 on a read means Alpaca no longer honours the token. */
export function isAuthFailure(result: AlpacaResult): boolean {
    return result.kind === "http" && (result.status === 401 || result.status === 403)
}

/** Loads one environment's connection for the verified user, or a response. */
export async function readyConnection(
    deps: AlpacaDeps, userId: string, environment: AlpacaEnvironment,
): Promise<ReadyConnection | Response> {
    let connections: StoredConnection[]
    try {
        connections = await deps.store!.loadConnections(userId)
    } catch {
        return STORE_UNAVAILABLE()
    }
    const connection = connections.find((c) => c.environment === environment)
    if (!connection) return NOT_LINKED(environment)
    const auth = connectionAuth(deps, userId, connection)
    if (!auth) {
        await markConnection(deps, userId, connection, { status: "reconnect_required", failureCode: "token_unreadable" })
        return RECONNECT_REQUIRED(environment)
    }
    return { connection, auth }
}

type ConnectionState = "active" | "reconnect_required" | "unavailable"

interface AccountView {
    environment: AlpacaEnvironment
    connectionState: ConnectionState
    readOnly: boolean
    accountId: string
    accountNumber: string | null
    status: string | null
    currency: string | null
    cash: string | null
    equity: string | null
    buyingPower: string | null
    tradingBlocked: boolean | null
    accountBlocked: boolean | null
    tradeSuspendedByUser: boolean | null
    patternDayTrader: boolean | null
    noShorting: boolean | null
    canPlaceOrders: boolean
    supportsLimitOrders: boolean
    linkedAt: string
    lastVerifiedAt: string | null
    failure: { code: string; at: string | null } | null
}

function view(
    connection: StoredConnection, state: ConnectionState, account: ProviderAccount | null,
    noShorting: boolean | null, failureCode: string | null, verifiedAt: string | null, isPaperOwner = false,
): AccountView {
    const environment = connection.environment
    const live = account && state === "active" ? account : null
    return {
        environment,
        connectionState: state,
        readOnly: environment === "live",
        accountId: connection.accountId,
        accountNumber: live?.accountNumber ?? connection.accountNumber,
        status: live?.status ?? null,
        currency: live?.currency ?? null,
        cash: live?.cash ?? null,
        equity: live?.equity ?? null,
        buyingPower: live?.buyingPower ?? null,
        tradingBlocked: live?.tradingBlocked ?? null,
        accountBlocked: live?.accountBlocked ?? null,
        tradeSuspendedByUser: live?.tradeSuspendedByUser ?? null,
        patternDayTrader: live?.patternDayTrader ?? null,
        noShorting: environment === "paper" && live ? noShorting : null,
        canPlaceOrders: environment === "paper" && !!live && live.status === "ACTIVE"
            && live.tradingBlocked === false && live.accountBlocked === false && live.tradeSuspendedByUser === false,
        supportsLimitOrders: environment === "paper" && isPaperOwner && !!live,
        linkedAt: connection.connectedAt,
        lastVerifiedAt: verifiedAt ?? connection.lastVerifiedAt,
        failure: failureCode ? { code: failureCode, at: new Date().toISOString() }
            : connection.status === "reconnect_required" && state !== "active" && connection.lastFailureCode
                ? { code: connection.lastFailureCode, at: connection.lastFailureAt } : null,
    }
}

async function accountFor(deps: AlpacaDeps, userId: string, connection: StoredConnection): Promise<AccountView> {
    const auth = connectionAuth(deps, userId, connection)
    if (!auth) {
        await markConnection(deps, userId, connection, { status: "reconnect_required", failureCode: "token_unreadable" })
        return view(connection, "reconnect_required", null, null, "token_unreadable", null)
    }
    const [accountResult, configResult] = await Promise.all([
        alpacaRequest(deps.fetch, connection.environment, "GET", "/v2/account", auth),
        connection.environment === "paper"
            ? alpacaRequest(deps.fetch, "paper", "GET", "/v2/account/configurations", auth)
            : Promise.resolve(null),
    ])
    if (isAuthFailure(accountResult)) {
        await markConnection(deps, userId, connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return view(connection, "reconnect_required", null, null, "unauthorized", null)
    }
    const account = accountResult.kind === "ok" ? parseAccount(accountResult.body) : null
    if (!account) {
        await markConnection(deps, userId, connection, { failureCode: "provider_unavailable" })
        return view(connection, connection.status === "reconnect_required" ? "reconnect_required" : "unavailable", null, null, "provider_unavailable", null)
    }
    if (account.id !== connection.accountId) {
        await markConnection(deps, userId, connection, { status: "reconnect_required", failureCode: "account_changed" })
        return view(connection, "reconnect_required", null, null, "account_changed", null)
    }
    await markConnection(deps, userId, connection, { status: "active", failureCode: null, verified: true })
    const noShorting = configResult?.kind === "ok" ? parseNoShorting(configResult.body) : null
    return view(connection, "active", account, noShorting, null, new Date().toISOString(), userId === deps.paperTestOwner)
}

/**
 * GET /api/alpaca/accounts
 *   200 {accounts: AccountView[], notLinked: ("paper"|"live")[]}
 *
 * Each linked environment is read independently: one failing never hides the
 * other. A never-linked environment appears only in notLinked; a linked one
 * whose token Alpaca refuses is connectionState "reconnect_required"; one
 * Alpaca didn't answer is "unavailable". Provider figures are null whenever
 * the state isn't "active".
 */
export async function getAccounts(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    let connections: StoredConnection[]
    try {
        connections = await deps.store.loadConnections(userId)
    } catch {
        return STORE_UNAVAILABLE()
    }
    const environments: readonly AlpacaEnvironment[] = deps.paperTestOwner ? ["paper"] : ALPACA_ENVIRONMENTS
    const ordered = environments.flatMap((env) => connections.filter((c) => c.environment === env).slice(0, 1))
    const accounts = await Promise.all(ordered.map((c) => accountFor(deps, userId, c)))
    const notLinked = environments.filter((env) => !ordered.some((c) => c.environment === env))
    return json({ accounts, notLinked })
}

/**
 * GET /api/alpaca/{paper|live}/positions
 *   200 {environment, accountId, positions: [{symbol, quantity, quantityAvailable, marketValue, side, assetClass}]}
 */
export async function getPositions(req: Request, deps: AlpacaDeps, environment: AlpacaEnvironment): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    const ready = await readyConnection(deps, userId, environment)
    if (ready instanceof Response) return ready
    const result = await alpacaRequest(deps.fetch, environment, "GET", "/v2/positions", ready.auth)
    if (isAuthFailure(result)) {
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return RECONNECT_REQUIRED(environment)
    }
    const positions = result.kind === "ok" ? parsePositions(result.body) : null
    if (!positions) {
        await markConnection(deps, userId, ready.connection, { failureCode: "provider_unavailable" })
        return PROVIDER_UNAVAILABLE()
    }
    return json({ environment, accountId: ready.connection.accountId, positions })
}

/**
 * POST /api/alpaca/{paper|live}/disconnect  {}
 *   200 {disconnected: true, environment, wasLinked, providerRevocation: "manual_required", message}
 *
 * Removes FinnaCalc's stored token and cancels unfinished attempts. Alpaca
 * documents no token revocation endpoint, so the app also tells the user how
 * to revoke FinnaCalc's access in their Alpaca account.
 */
export async function disconnect(req: Request, deps: AlpacaDeps, environment: AlpacaEnvironment): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    let wasLinked: boolean
    try {
        wasLinked = await deps.store.disconnect(userId, environment)
    } catch {
        return STORE_UNAVAILABLE()
    }
    return json({
        disconnected: true,
        environment,
        wasLinked,
        providerRevocation: "manual_required",
        message: deps.directPaper && environment === "paper"
            ? "FinnaCalc removed this Paper connection. Manage the Paper API key in your Alpaca dashboard."
            : "FinnaCalc deleted its access to this Alpaca account. To also revoke the authorization at Alpaca, "
            + "sign in at app.alpaca.markets and remove FinnaCalc from the apps connected to your account.",
    })
}
