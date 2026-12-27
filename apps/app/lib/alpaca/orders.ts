import { sha256Hex } from "./crypto"
import {
    failure, json, NOT_AUTHENTICATED, NOT_CONFIGURED, PROVIDER_UNAVAILABLE, RECONNECT_REQUIRED,
    STORE_UNAVAILABLE, type AlpacaDeps,
} from "./deps"
import { isAuthFailure, markConnection, readyConnection, type ReadyConnection } from "./accounts"
import { alpacaRequest, type AlpacaRequestAuth, type AlpacaResult } from "./http"
import { compareDecimal, parseAccount, parseAsset, parseNoShorting, parseOrder, parsePosition, type Order } from "./normalize"
import type { PaperOrderRow } from "./store"

/**
 * Paper orders. Every provider call in this file names the "paper"
 * environment literally; there is no live order path anywhere.
 *
 * MVP: US-listed equities and ETFs, market and whole-share limit orders, time in force DAY, whole
 * shares, long only. A sell must be covered by the long position's available
 * quantity AND the paper account must have Alpaca's broker-side `no_shorting`
 * configuration on, so a race between two sells can never open a short.
 *
 * Idempotency: the client's clientOrderId is sent to Alpaca as
 * client_order_id and recorded in alpaca_paper_orders keyed by the provider
 * account. Only the request that first claims an id ever POSTs it, once. Any
 * repeat reconciles by Alpaca's lookup only; if Alpaca reports no such order
 * after an ambiguous submission, the state stays "unknown" — it is never
 * resubmitted and never reported as rejected. The same id with a different
 * payload is a conflict, never a success.
 */

const SYMBOL = /^[A-Z]{1,5}(?:\.[A-Z]{1,2})?$/
const WHOLE_SHARES = /^[1-9][0-9]{0,6}$/
const LIMIT_PRICE = /^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,4})?$/
const USD_AMOUNT = /^[1-9][0-9]{0,6}\.[0-9]{2}$/
const CLIENT_ORDER_ID = /^[A-Za-z0-9._:-]{8,64}$/
const LISTED_EXCHANGES = new Set(["NYSE", "NASDAQ", "ARCA", "NYSEARCA", "AMEX", "BATS"])
const ALLOWED_FIELDS = new Set(["accountId", "symbol", "side", "quantity", "notional", "clientOrderId", "type", "timeInForce", "environment", "limitPrice"])

interface Intent {
    accountId: string
    symbol: string
    side: "buy" | "sell"
    amount: { kind: "shares" | "dollars"; value: string }
    clientOrderId: string
    type: "market" | "limit"
    limitPrice: string | null
}

function invalid(field: string, message: string): Response {
    return failure(400, "invalid_order", message, { field })
}

function parseIntent(body: unknown): Intent | Response {
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("body", "Send the order as a JSON object.")
    const raw = body as Record<string, unknown>
    const unknown = Object.keys(raw).find((k) => !ALLOWED_FIELDS.has(k))
    if (unknown) return invalid(unknown, `Unsupported field: ${unknown}.`)
    if (raw.environment !== undefined && raw.environment !== "paper") return invalid("environment", "Orders are paper only.")
    const type = raw.type === undefined ? "market" : raw.type
    if (type !== "market" && type !== "limit") return invalid("type", "Choose Market or Limit.")
    const limitPrice = canonicalLimit(raw.limitPrice)
    if (type === "limit" && limitPrice === null) return invalid("limitPrice", "Enter a valid positive limit price.")
    if (type === "market" && raw.limitPrice !== undefined) return invalid("limitPrice", "Market orders cannot include a limit price.")
    if (raw.timeInForce !== undefined && raw.timeInForce !== "day") return invalid("timeInForce", "Only DAY orders are supported.")
    if (typeof raw.accountId !== "string" || raw.accountId.length === 0 || raw.accountId.length > 128) {
        return invalid("accountId", "Confirm the paper account the order is for.")
    }
    const symbol = typeof raw.symbol === "string" ? raw.symbol.trim().toUpperCase() : ""
    if (!SYMBOL.test(symbol)) return invalid("symbol", "Enter a US stock or ETF ticker.")
    if (raw.side !== "buy" && raw.side !== "sell") return invalid("side", "Side must be buy or sell.")
    let amount: Intent["amount"]
    if (raw.notional !== undefined) {
        if (type === "limit") return invalid("notional", "Limit orders require a whole-share quantity.")
        if (raw.quantity !== undefined || typeof raw.notional !== "string" || !USD_AMOUNT.test(raw.notional)) {
            return invalid("notional", "Enter a USD amount of at least $1 with two decimal places, without a share quantity.")
        }
        amount = { kind: "dollars", value: raw.notional }
    } else {
        if (typeof raw.quantity !== "string" || !WHOLE_SHARES.test(raw.quantity)) {
            return invalid("quantity", "Quantity must be a whole number of shares, as a string, from 1 to 9999999.")
        }
        amount = { kind: "shares", value: raw.quantity }
    }
    if (typeof raw.clientOrderId !== "string" || !CLIENT_ORDER_ID.test(raw.clientOrderId)) {
        return invalid("clientOrderId", "clientOrderId must be 8–64 characters of letters, digits, '.', '_', ':' or '-'.")
    }
    return { accountId: raw.accountId, symbol, side: raw.side, amount, clientOrderId: raw.clientOrderId, type, limitPrice }
}

function canonicalLimit(value: unknown): string | null {
    if (typeof value !== "string" || !LIMIT_PRICE.test(value) || compareDecimal(value, "0") <= 0) return null
    const [whole, fraction = ""] = value.split(".")
    if (whole !== "0" && fraction.length > 2) return null
    const trimmed = fraction.replace(/0+$/, "")
    return trimmed ? whole + "." + trimmed : whole
}

// The existing text column also stores the limit for new orders. Keep the
// legacy market representation and hash byte-for-byte for reconciliation.
function storedAmount(i: Intent): string {
    if (i.type === "limit") return "LIMIT:" + i.amount.value + ":" + i.limitPrice
    return i.amount.kind === "shares" ? i.amount.value : "USD:" + i.amount.value
}

function readAmount(stored: string): Pick<Intent, "amount" | "type" | "limitPrice"> | null {
    if (WHOLE_SHARES.test(stored)) return { amount: { kind: "shares", value: stored }, type: "market", limitPrice: null }
    if (stored.startsWith("USD:") && USD_AMOUNT.test(stored.slice(4))) {
        return { amount: { kind: "dollars", value: stored.slice(4) }, type: "market", limitPrice: null }
    }
    const parts = stored.split(":")
    const price = canonicalLimit(parts[2])
    if (parts.length === 3 && parts[0] === "LIMIT" && WHOLE_SHARES.test(parts[1]) && price !== null) {
        return { amount: { kind: "shares", value: parts[1] }, type: "limit", limitPrice: price }
    }
    return null
}

function payloadHash(i: Intent): string {
    return sha256Hex(JSON.stringify(["v1", i.accountId, i.symbol, i.side, storedAmount(i), i.type, "day"]))
}

function matches(order: Order, i: Intent): boolean {
    if (order.clientOrderId !== i.clientOrderId || order.symbol !== i.symbol || order.side !== i.side
        || order.type !== i.type || order.timeInForce !== "day") return false
    if (i.limitPrice !== null
        ? order.limitPrice === null || compareDecimal(order.limitPrice, i.limitPrice) !== 0
        : order.limitPrice !== null) return false
    return i.amount.kind === "dollars"
        ? order.notional !== null && compareDecimal(order.notional, i.amount.value) === 0
        : order.notional === null && order.quantity !== null && compareDecimal(order.quantity, i.amount.value) === 0
}

/** The provider ultimately checks the fill, including changes after our read. */
function coversNotional(quantity: string, price: string, dollars: string): boolean {
    if (compareDecimal(price, "0") <= 0 || compareDecimal(quantity, "0") <= 0) return false
    const scaled = (value: string, scale: number) => {
        const [whole, fraction = ""] = value.split(".")
        return BigInt(whole + fraction.padEnd(scale, "0"))
    }
    return scaled(quantity, 20) * scaled(price, 20) >= scaled(dollars, 40)
}

function lookupPath(clientOrderId: string): string {
    return `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`
}

type Lookup = { kind: "found"; order: Order } | { kind: "absent" } | { kind: "unauthorized" } | { kind: "unknown" }

async function lookup(deps: AlpacaDeps, auth: AlpacaRequestAuth, clientOrderId: string): Promise<Lookup> {
    const result = await alpacaRequest(deps.fetch, "paper", "GET", lookupPath(clientOrderId), auth)
    if (result.kind === "ok") {
        const order = parseOrder(result.body)
        return order ? { kind: "found", order } : { kind: "unknown" }
    }
    if (result.kind === "http" && result.status === 404) return { kind: "absent" }
    if (isAuthFailure(result)) return { kind: "unauthorized" }
    return { kind: "unknown" }
}

const CONFLICT = () => failure(409, "client_order_id_conflict",
    "This clientOrderId was already used for a different order. Nothing new was placed.")
const UNKNOWN = (clientOrderId: string) => failure(202, "order_status_unknown",
    "Alpaca didn't confirm the order. Don't place it again: retry this same request, or check GET /api/alpaca/paper/orders/{clientOrderId}.",
    { state: "unknown", clientOrderId, retryable: true }, { "Retry-After": "5" })
const REJECTED = (clientOrderId: string, reason: string | null) => failure(422, "order_rejected",
    "Alpaca rejected this order. Nothing was placed. Use a new clientOrderId to try again.",
    { state: "rejected", clientOrderId, reason })
const CONNECTION_CHANGED = () => failure(409, "connection_changed",
    "Your Alpaca paper connection changed while placing this order. Nothing was placed. Review and try again.")

function placed(order: Order, accountId: string, replayed: boolean): Response {
    return json({ environment: "paper", accountId, order, replayed }, replayed ? 200 : 201)
}

async function record(deps: AlpacaDeps, userId: string, i: Intent, update: Parameters<NonNullable<AlpacaDeps["store"]>["updatePaperOrder"]>[3]) {
    try {
        await deps.store!.updatePaperOrder(userId, i.accountId, i.clientOrderId, update)
    } catch {
        /* the ledger reconciles from Alpaca on the next request */
    }
}

/** Server-side checks before any new submission. */
async function precheck(deps: AlpacaDeps, userId: string, ready: ReadyConnection, i: Intent): Promise<Response | null> {
    const call = (path: string) => alpacaRequest(deps.fetch, "paper", "GET", path, ready.auth)
    const authFailed = async (result: AlpacaResult) => {
        if (!isAuthFailure(result)) return false
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return true
    }

    const accountResult = await call("/v2/account")
    if (await authFailed(accountResult)) return RECONNECT_REQUIRED("paper")
    const account = accountResult.kind === "ok" ? parseAccount(accountResult.body) : null
    if (!account) return PROVIDER_UNAVAILABLE()
    if (account.id !== ready.connection.accountId) {
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "account_changed" })
        return RECONNECT_REQUIRED("paper")
    }
    if (account.status !== "ACTIVE" || account.tradingBlocked !== false || account.accountBlocked !== false
        || account.tradeSuspendedByUser !== false) {
        return failure(422, "account_not_tradable", "Alpaca reports this paper account can't trade right now.")
    }

    const assetResult = await call(`/v2/assets/${encodeURIComponent(i.symbol)}`)
    if (await authFailed(assetResult)) return RECONNECT_REQUIRED("paper")
    if (assetResult.kind === "http" && (assetResult.status === 404 || assetResult.status === 422)) {
        return failure(422, "asset_not_found", `${i.symbol} isn't a security Alpaca lists.`, { field: "symbol" })
    }
    const asset = assetResult.kind === "ok" ? parseAsset(assetResult.body) : null
    if (!asset) return PROVIDER_UNAVAILABLE()
    if (asset.symbol !== i.symbol || asset.assetClass !== "us_equity" || asset.status !== "active"
        || asset.tradable !== true || !asset.exchange || !LISTED_EXCHANGES.has(asset.exchange)) {
        return failure(422, "asset_not_supported", `${i.symbol} isn't a tradable US-listed stock or ETF.`, { field: "symbol" })
    }

    if (i.amount.kind === "dollars" && (account.currency !== "USD" || asset.fractionable !== true)) {
        return failure(422, "dollar_orders_unavailable", "This Paper account and symbol do not support dollar orders.")
    }

    if (i.side === "sell") {
        const configResult = await call("/v2/account/configurations")
        if (await authFailed(configResult)) return RECONNECT_REQUIRED("paper")
        if (configResult.kind !== "ok") return PROVIDER_UNAVAILABLE()
        if (parseNoShorting(configResult.body) !== true) {
            return failure(422, "shorting_not_disabled",
                "Selling needs your Alpaca paper account set to long-only. Turn on \"no shorting\" in the paper account's settings at Alpaca, then try again.")
        }
        const positionResult = await call(`/v2/positions/${encodeURIComponent(i.symbol)}`)
        if (await authFailed(positionResult)) return RECONNECT_REQUIRED("paper")
        const insufficient = () => failure(422, "insufficient_position",
            `You can sell at most the ${i.symbol} shares you hold and aren't already selling.`, { field: "quantity" })
        if (positionResult.kind === "http" && positionResult.status === 404) return insufficient()
        const position = positionResult.kind === "ok" ? parsePosition(positionResult.body) : null
        if (!position) return PROVIDER_UNAVAILABLE()
        if (position.symbol !== i.symbol || position.side !== "long" || position.quantityAvailable === null) return insufficient()
        if (i.amount.kind === "shares") {
            if (compareDecimal(position.quantityAvailable, i.amount.value) < 0) return insufficient()
        } else if (!position.currentPrice || !coversNotional(position.quantityAvailable, position.currentPrice, i.amount.value)) {
            return insufficient()
        }
    }
    return null
}

/** Right before a POST: the connection must still be the generation we validated. */
async function stillCurrent(deps: AlpacaDeps, userId: string, ready: ReadyConnection): Promise<boolean> {
    try {
        const connections = await deps.store!.loadConnections(userId)
        const paper = connections.find((c) => c.environment === "paper")
        return !!paper && paper.attemptId === ready.connection.attemptId && paper.accountId === ready.connection.accountId
    } catch {
        return false
    }
}

async function submit(deps: AlpacaDeps, userId: string, ready: ReadyConnection, i: Intent): Promise<Response> {
    if (!(await stillCurrent(deps, userId, ready))) {
        await record(deps, userId, i, { state: "rejected", failureCode: "connection_changed" })
        return CONNECTION_CHANGED()
    }
    const result = await alpacaRequest(deps.fetch, "paper", "POST", "/v2/orders", ready.auth, {
        symbol: i.symbol,
        ...(i.amount.kind === "shares" ? { qty: i.amount.value } : { notional: i.amount.value }),
        side: i.side,
        type: i.type,
        ...(i.limitPrice === null ? {} : { limit_price: i.limitPrice }),
        time_in_force: "day",
        client_order_id: i.clientOrderId,
    })
    if (result.kind === "ok") {
        const order = parseOrder(result.body)
        if (order && matches(order, i)) {
            await record(deps, userId, i, { state: "submitted", providerOrderId: order.id, providerStatus: order.status, failureCode: null })
            return placed(order, i.accountId, false)
        }
    }
    if (result.kind === "http" && result.status === 401) {
        // Unauthenticated requests are not processed: nothing was placed.
        await record(deps, userId, i, { state: "rejected", failureCode: "unauthorized" })
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return RECONNECT_REQUIRED("paper")
    }
    // Anything else is ambiguous until Alpaca's own record says otherwise.
    const found = await lookup(deps, ready.auth, i.clientOrderId)
    if (found.kind === "found") {
        if (!matches(found.order, i)) {
            await record(deps, userId, i, { state: "conflict", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: "payload_mismatch" })
            return CONFLICT()
        }
        await record(deps, userId, i, { state: "submitted", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: null })
        return placed(found.order, i.accountId, false)
    }
    const definitive = result.kind === "http" && [400, 403, 422].includes(result.status)
    if (found.kind === "absent" && definitive) {
        const reason = `provider_${(result as { status: number }).status}`
        await record(deps, userId, i, { state: "rejected", failureCode: reason })
        return REJECTED(i.clientOrderId, reason)
    }
    return UNKNOWN(i.clientOrderId)
}

/** A known clientOrderId: Alpaca's record decides. Never POSTs. */
async function reconcile(deps: AlpacaDeps, userId: string, ready: ReadyConnection, i: Intent, row: Pick<PaperOrderRow, "state" | "failureCode">): Promise<Response> {
    const found = await lookup(deps, ready.auth, i.clientOrderId)
    if (found.kind === "found") {
        if (!matches(found.order, i)) {
            await record(deps, userId, i, { state: "conflict", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: "payload_mismatch" })
            return CONFLICT()
        }
        await record(deps, userId, i, { state: "submitted", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: null })
        return placed(found.order, i.accountId, true)
    }
    if (found.kind === "unauthorized") {
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return RECONNECT_REQUIRED("paper")
    }
    if (found.kind === "unknown") return UNKNOWN(i.clientOrderId)
    if (row.state === "rejected") return REJECTED(i.clientOrderId, row.failureCode)
    if (row.state === "conflict") return CONFLICT()
    if (row.state === "submitted") return PROVIDER_UNAVAILABLE()
    // 'submitting' and absent: the first request may still be in flight, or its
    // POST may never have arrived. Either way only Alpaca can settle it.
    return UNKNOWN(i.clientOrderId)
}

function claimInput(userId: string, ready: ReadyConnection, i: Intent) {
    return {
        userId, connectionAttemptId: ready.connection.attemptId, accountId: i.accountId,
        clientOrderId: i.clientOrderId, symbol: i.symbol, side: i.side, qty: storedAmount(i), payloadHash: payloadHash(i),
    }
}

/**
 * POST /api/alpaca/paper/orders
 *   {accountId, symbol, side: "buy"|"sell", quantity: "<whole shares>" OR notional: "<USD dollars>", clientOrderId, type?: "market"|"limit", limitPrice?: "<USD per share>", timeInForce?: "day"}
 *   201 {environment: "paper", accountId, order, replayed: false}   placed now
 *   200 {environment: "paper", accountId, order, replayed: true}    already placed by an earlier identical request
 *   202 {error: "order_status_unknown", state: "unknown", clientOrderId, retryable: true}
 *   409 client_order_id_conflict | account_mismatch | connection_changed | reconnect_required
 *   422 order_rejected | asset_not_found | asset_not_supported | account_not_tradable | shorting_not_disabled | insufficient_position
 */
export async function placePaperOrder(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    let body: unknown
    try { body = await req.json() } catch { body = null }
    const intent = parseIntent(body)
    if (intent instanceof Response) return intent
    if (intent.type === "limit" && userId !== deps.paperTestOwner) {
        return failure(422, "limit_orders_unavailable", "Limit orders are available on the owner Paper Preview only.")
    }
    if (intent.amount.kind === "dollars" && userId !== deps.paperTestOwner) {
        return failure(422, "dollar_orders_unavailable", "Dollar orders are available on the owner Paper Preview only.")
    }

    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    if (intent.accountId !== ready.connection.accountId) {
        return failure(409, "account_mismatch", "The confirmed account isn't your linked Alpaca paper account. Refresh and confirm again.")
    }

    let existing: PaperOrderRow | null
    try {
        existing = await deps.store.loadPaperOrder(userId, intent.accountId, intent.clientOrderId)
    } catch {
        return STORE_UNAVAILABLE()
    }
    if (existing) {
        if (existing.payloadHash !== payloadHash(intent)) return CONFLICT()
        return reconcile(deps, userId, ready, intent, existing)
    }

    const blocked = await precheck(deps, userId, ready, intent)
    if (blocked) return blocked
    let claim
    try {
        claim = await deps.store.claimPaperOrder(claimInput(userId, ready, intent))
    } catch {
        return STORE_UNAVAILABLE()
    }
    switch (claim.outcome) {
        case "claimed":
            return submit(deps, userId, ready, intent)
        case "stale_connection":
            return CONNECTION_CHANGED()
        case "conflict":
            return CONFLICT()
        default:
            // Another identical request claimed it first: reconcile, never resubmit here.
            return reconcile(deps, userId, ready, intent, { state: claim.state ?? "submitting", failureCode: claim.failureCode })
    }
}

/**
 * GET /api/alpaca/paper/orders
 *   200 {environment: "paper", accountId, orders: Order[]}   newest first, up to 100, all statuses
 */
export async function listPaperOrders(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    const params = new URL(req.url).searchParams
    const symbol = params.get("symbol")
    const before = params.get("before")
    const compact = params.get("recent") === "true"
    const accountHistory = params.get("history") === "true"
    if ((symbol !== null && !/^[A-Z0-9]{1,16}(?:[./-][A-Z0-9]{1,15})?$/.test(symbol))
        || (before !== null && ((!symbol && !accountHistory) || !/^[A-Za-z0-9_-]{1,128}$/.test(before)))
        || (compact && (!symbol || before !== null || accountHistory))) {
        return failure(400, "invalid_filter", "Invalid transaction history filters.")
    }
    const limit = compact ? 3 : 100
    const query = new URLSearchParams({ status: "all", limit: String(limit), direction: "desc" })
    if (symbol) query.set("symbols", symbol)
    if (before) query.set("before_order_id", before)
    const result = await alpacaRequest(deps.fetch, "paper", "GET", "/v2/orders?" + query, ready.auth)
    if (isAuthFailure(result)) {
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return RECONNECT_REQUIRED("paper")
    }
    if (result.kind !== "ok" || !Array.isArray(result.body)) return PROVIDER_UNAVAILABLE()
    const orders = result.body.map(parseOrder).filter((o): o is Order => o !== null)
    if (!symbol && !accountHistory) return json({ environment: "paper", accountId: ready.connection.accountId, orders })
    if (result.body.length > limit || orders.length !== result.body.length
        || orders.some((order) => order.id === before || (symbol !== null && order.symbol !== symbol))) return PROVIDER_UNAVAILABLE()
    const nextCursor = !compact && orders.length === limit ? orders.at(-1)?.id : null
    return json({ environment: "paper", accountId: ready.connection.accountId, orders, nextCursor })
}

/**
 * GET /api/alpaca/paper/orders/{clientOrderId}
 *   200 {environment: "paper", accountId, clientOrderId, state: "submitted", order}
 *   200 {environment: "paper", accountId, clientOrderId, state: "unknown"|"rejected"|"submitted", order: null, reason}
 *       (order null: Alpaca has no order under this id; "submitted" with null means
 *       Alpaca no longer returns an order it previously confirmed)
 *   404 order_not_found (never submitted through FinnaCalc by this user for this account)
 *   409 client_order_id_conflict
 */
export async function getPaperOrder(req: Request, deps: AlpacaDeps, clientOrderId: string): Promise<Response> {
    if (!deps.config || !deps.store) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId) return NOT_AUTHENTICATED()
    if (!CLIENT_ORDER_ID.test(clientOrderId)) return failure(404, "order_not_found", "No such order.")
    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    let row: PaperOrderRow | null
    try {
        row = await deps.store.loadPaperOrder(userId, ready.connection.accountId, clientOrderId)
    } catch {
        return STORE_UNAVAILABLE()
    }
    if (!row) return failure(404, "order_not_found", "No such order.")
    const amount = readAmount(row.qty)
    if (!amount) return STORE_UNAVAILABLE()
    const intent: Intent = { accountId: row.accountId, symbol: row.symbol, side: row.side, ...amount, clientOrderId }
    const found = await lookup(deps, ready.auth, clientOrderId)
    const base = { environment: "paper", accountId: row.accountId, clientOrderId }
    if (found.kind === "found") {
        if (!matches(found.order, intent)) {
            await record(deps, userId, intent, { state: "conflict", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: "payload_mismatch" })
            return CONFLICT()
        }
        await record(deps, userId, intent, { state: "submitted", providerOrderId: found.order.id, providerStatus: found.order.status, failureCode: null })
        return json({ ...base, state: "submitted", order: found.order })
    }
    if (found.kind === "unauthorized") {
        await markConnection(deps, userId, ready.connection, { status: "reconnect_required", failureCode: "unauthorized" })
        return RECONNECT_REQUIRED("paper")
    }
    if (found.kind === "unknown") return PROVIDER_UNAVAILABLE()
    if (row.state === "conflict") return CONFLICT()
    const state = row.state === "submitting" ? "unknown" : row.state
    return json({ ...base, state, order: null, reason: row.failureCode })
}
