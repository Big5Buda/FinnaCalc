import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import type { AlpacaEnvironment } from "./config"

/**
 * Persistence boundary for Alpaca Connect. The Supabase implementation calls
 * the security-definer functions in supabase/alpaca_connections.sql with the
 * service-role key; every race-sensitive transition happens inside one of
 * those functions under a per-(user, environment) advisory lock.
 */

export type CallbackClaim = {
    attemptId: string
    userId: string
    environment: AlpacaEnvironment
    outcome: "claimed" | "expired" | "used"
}

export type CallbackResult =
    | { status: "authorized"; codeCiphertext: string }
    | { status: "denied" | "failed"; failureCode: string }

export type BeginRedeemOutcome =
    | "exchange" | "connected" | "pending" | "denied" | "failed" | "expired" | "superseded" | "canceled" | "not_found"

export interface BeginRedeemResult {
    outcome: BeginRedeemOutcome
    environment: AlpacaEnvironment | null
    /** Present only with outcome "exchange"; already cleared from storage. */
    codeCiphertext: string | null
    accountId: string | null
    accountNumber: string | null
    failureCode: string | null
}

export type FinishRedeemOutcome = "connected" | "superseded" | "canceled" | "expired" | "not_found"

export interface VerifiedGrant {
    tokenCiphertext: string
    scope: string
    accountId: string
    accountNumber: string | null
}

export interface StoredConnection {
    environment: AlpacaEnvironment
    /** Connection generation: the attempt that produced this row. */
    attemptId: string
    accountId: string
    accountNumber: string | null
    scope: string
    tokenCiphertext: string
    status: "active" | "reconnect_required"
    lastFailureCode: string | null
    lastFailureAt: string | null
    lastVerifiedAt: string | null
    connectedAt: string
}

export interface ConnectionMark {
    status?: "active" | "reconnect_required"
    failureCode: string | null
    verified?: boolean
}

export type PaperOrderState = "submitting" | "submitted" | "rejected" | "conflict"

export interface PaperOrderClaimInput {
    userId: string
    accountId: string
    clientOrderId: string
    symbol: string
    side: "buy" | "sell"
    qty: string
    payloadHash: string
    /** Fence: the claim fails unless this attempt still owns the paper connection. */
    connectionAttemptId: string
}

export interface PaperOrderClaim {
    outcome: "claimed" | "existing" | "conflict" | "stale_connection"
    state: PaperOrderState | null
    failureCode: string | null
}

export interface PaperOrderRow {
    accountId: string
    clientOrderId: string
    symbol: string
    side: "buy" | "sell"
    qty: string
    payloadHash: string
    state: PaperOrderState
    failureCode: string | null
}

export interface PaperOrderUpdate {
    state: PaperOrderState
    providerOrderId?: string | null
    providerStatus?: string | null
    failureCode?: string | null
}

export interface AlpacaStore {
    beginAttempt(input: { attemptId: string; userId: string; environment: AlpacaEnvironment; stateHash: string; ttlSeconds: number }): Promise<void>
    claimCallback(stateHash: string): Promise<CallbackClaim | null>
    completeCallback(attemptId: string, result: CallbackResult): Promise<boolean>
    beginRedeem(attemptId: string, userId: string): Promise<BeginRedeemResult>
    finishRedeem(attemptId: string, userId: string, grant: VerifiedGrant): Promise<FinishRedeemOutcome>
    failRedeem(attemptId: string, userId: string, failureCode: string): Promise<void>
    loadConnections(userId: string): Promise<StoredConnection[]>
    /** Applies only while the stored connection is still generation `attemptId`,
     * so a slow response for an old connection never marks a new one. */
    markConnection(userId: string, environment: AlpacaEnvironment, attemptId: string, mark: ConnectionMark): Promise<void>
    disconnect(userId: string, environment: AlpacaEnvironment): Promise<boolean>
    claimPaperOrder(input: PaperOrderClaimInput): Promise<PaperOrderClaim>
    loadPaperOrder(userId: string, accountId: string, clientOrderId: string): Promise<PaperOrderRow | null>
    updatePaperOrder(userId: string, accountId: string, clientOrderId: string, update: PaperOrderUpdate): Promise<void>
}

export class AlpacaStoreError extends Error {}

function storeError(error: { code?: string; message?: string }): AlpacaStoreError {
    // Never surface database text to clients; routes map this to a fixed message.
    if (error.code === "42P01" || error.code === "42883" || error.code === "PGRST202") {
        return new AlpacaStoreError("alpaca_store_missing: run supabase/alpaca_connections.sql")
    }
    return new AlpacaStoreError("alpaca_store_error")
}

function env(value: unknown): AlpacaEnvironment {
    if (value === "paper" || value === "live") return value
    throw new AlpacaStoreError("alpaca_store_error")
}

export function createSupabaseAlpacaStore(processEnv: Record<string, string | undefined> = process.env): AlpacaStore | null {
    const url = processEnv.NEXT_PUBLIC_SUPABASE_URL
    const serviceRole = processEnv.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceRole) return null
    let client: SupabaseClient | null = null
    const db = () => client ??= createClient(url, serviceRole, { auth: { autoRefreshToken: false, persistSession: false } })

    async function rpcRows(name: string, args: Record<string, unknown>): Promise<any[]> {
        const { data, error } = await db().rpc(name, args)
        if (error) throw storeError(error)
        return Array.isArray(data) ? data : data == null ? [] : [data]
    }

    return {
        async beginAttempt(i) {
            await rpcRows("alpaca_begin_attempt", {
                p_attempt_id: i.attemptId, p_user_id: i.userId, p_environment: i.environment,
                p_state_hash: i.stateHash, p_ttl_seconds: i.ttlSeconds,
            })
        },
        async claimCallback(stateHash) {
            const [row] = await rpcRows("alpaca_claim_callback", { p_state_hash: stateHash })
            if (!row) return null
            return { attemptId: row.attempt_id, userId: row.user_id, environment: env(row.environment), outcome: row.outcome }
        },
        async completeCallback(attemptId, result) {
            const { data, error } = await db().rpc("alpaca_complete_callback", result.status === "authorized"
                ? { p_attempt_id: attemptId, p_status: "authorized", p_failure_code: null, p_code_ciphertext: result.codeCiphertext }
                : { p_attempt_id: attemptId, p_status: result.status, p_failure_code: result.failureCode, p_code_ciphertext: null })
            if (error) throw storeError(error)
            return data === true
        },
        async beginRedeem(attemptId, userId) {
            const [row] = await rpcRows("alpaca_begin_redeem", { p_attempt_id: attemptId, p_user_id: userId })
            if (!row) throw new AlpacaStoreError("alpaca_store_error")
            return {
                outcome: row.outcome,
                environment: row.environment ? env(row.environment) : null,
                codeCiphertext: row.code_ciphertext ?? null,
                accountId: row.account_id ?? null,
                accountNumber: row.account_number ?? null,
                failureCode: row.failure_code ?? null,
            }
        },
        async finishRedeem(attemptId, userId, grant) {
            const { data, error } = await db().rpc("alpaca_finish_redeem", {
                p_attempt_id: attemptId, p_user_id: userId, p_token_ciphertext: grant.tokenCiphertext,
                p_scope: grant.scope, p_account_id: grant.accountId, p_account_number: grant.accountNumber,
            })
            if (error) throw storeError(error)
            if (typeof data !== "string") throw new AlpacaStoreError("alpaca_store_error")
            return data as FinishRedeemOutcome
        },
        async failRedeem(attemptId, userId, failureCode) {
            const { error } = await db().rpc("alpaca_fail_redeem", { p_attempt_id: attemptId, p_user_id: userId, p_failure_code: failureCode })
            if (error) throw storeError(error)
        },
        async loadConnections(userId) {
            const { data, error } = await db().from("alpaca_connections")
                .select("environment, attempt_id, account_id, account_number, scope, token_ciphertext, status, last_failure_code, last_failure_at, last_verified_at, connected_at")
                .eq("user_id", userId)
            if (error) throw storeError(error)
            return (data ?? []).map((row: any) => ({
                environment: env(row.environment),
                attemptId: row.attempt_id,
                accountId: row.account_id,
                accountNumber: row.account_number ?? null,
                scope: row.scope,
                tokenCiphertext: row.token_ciphertext,
                status: row.status === "reconnect_required" ? "reconnect_required" : "active",
                lastFailureCode: row.last_failure_code ?? null,
                lastFailureAt: row.last_failure_at ?? null,
                lastVerifiedAt: row.last_verified_at ?? null,
                connectedAt: row.connected_at,
            }))
        },
        async markConnection(userId, environment, attemptId, mark) {
            const now = new Date().toISOString()
            const patch: Record<string, unknown> = {
                last_failure_code: mark.failureCode,
                last_failure_at: mark.failureCode ? now : null,
            }
            if (mark.status) patch.status = mark.status
            if (mark.verified) patch.last_verified_at = now
            const { error } = await db().from("alpaca_connections").update(patch)
                .eq("user_id", userId).eq("environment", environment).eq("attempt_id", attemptId)
            if (error) throw storeError(error)
        },
        async disconnect(userId, environment) {
            const { data, error } = await db().rpc("alpaca_disconnect", { p_user_id: userId, p_environment: environment })
            if (error) throw storeError(error)
            return data === true
        },
        async claimPaperOrder(i) {
            const [row] = await rpcRows("alpaca_claim_paper_order", {
                p_user_id: i.userId, p_connection_attempt_id: i.connectionAttemptId, p_account_id: i.accountId, p_client_order_id: i.clientOrderId,
                p_symbol: i.symbol, p_side: i.side, p_qty: i.qty, p_payload_hash: i.payloadHash,
            })
            if (!row) throw new AlpacaStoreError("alpaca_store_error")
            return { outcome: row.outcome, state: row.state ?? null, failureCode: row.failure_code ?? null }
        },
        async loadPaperOrder(userId, accountId, clientOrderId) {
            const { data, error } = await db().from("alpaca_paper_orders")
                .select("account_id, client_order_id, symbol, side, qty, payload_hash, state, failure_code")
                .eq("user_id", userId).eq("account_id", accountId).eq("client_order_id", clientOrderId)
                .maybeSingle()
            if (error) throw storeError(error)
            if (!data) return null
            const row = data as any
            return {
                accountId: row.account_id, clientOrderId: row.client_order_id, symbol: row.symbol,
                side: row.side, qty: row.qty, payloadHash: row.payload_hash, state: row.state,
                failureCode: row.failure_code ?? null,
            }
        },
        async updatePaperOrder(userId, accountId, clientOrderId, update) {
            const patch: Record<string, unknown> = { state: update.state, updated_at: new Date().toISOString() }
            if (update.providerOrderId !== undefined) patch.provider_order_id = update.providerOrderId
            if (update.providerStatus !== undefined) patch.provider_status = update.providerStatus
            if (update.failureCode !== undefined) patch.failure_code = update.failureCode
            const { error } = await db().from("alpaca_paper_orders").update(patch)
                .eq("user_id", userId).eq("account_id", accountId).eq("client_order_id", clientOrderId)
            if (error) throw storeError(error)
        },
    }
}
