import { randomUUID } from "node:crypto"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { readAlpacaConfig, type AlpacaConfig } from "./config"
import { newOAuthState } from "./crypto"
import type { FetchLike } from "./http"
import { createSupabaseAlpacaStore, type AlpacaStore } from "./store"

/** Injected boundaries, so tests replace HTTP, storage and identity. */
export interface AlpacaDeps {
    config: AlpacaConfig | null
    store: AlpacaStore | null
    fetch: FetchLike
    verifyUser(req: Request): Promise<string | null>
    newId(): string
    newState(): string
}

export function defaultAlpacaDeps(): AlpacaDeps {
    return {
        config: readAlpacaConfig(),
        store: createSupabaseAlpacaStore(),
        fetch: (input, init) => fetch(input, init),
        verifyUser: verifiedAppUserId,
        newId: randomUUID,
        newState: newOAuthState,
    }
}

const NO_STORE = { "Cache-Control": "no-store, private", Pragma: "no-cache" }

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
    return Response.json(body, { status, headers: { ...NO_STORE, ...extra } })
}

/** Fixed, client-safe error. Provider and database text never appear here. */
export function failure(status: number, error: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
    return json({ error, message, ...extra }, status, headers)
}

export function redirect(location: string): Response {
    return new Response(null, {
        status: 303,
        headers: { ...NO_STORE, Location: location, "Referrer-Policy": "no-referrer" },
    })
}

export const NOT_CONFIGURED = () => failure(503, "alpaca_not_configured", "Alpaca connections aren't available right now.")
export const NOT_AUTHENTICATED = () => failure(401, "not_authenticated", "Sign in to FinnaCalc to use Alpaca.")
export const STORE_UNAVAILABLE = () => failure(503, "storage_unavailable", "Alpaca connections are temporarily unavailable. Try again shortly.")
export const PROVIDER_UNAVAILABLE = () => failure(502, "provider_unavailable", "Alpaca didn't respond. Try again shortly.")
export const NOT_LINKED = (environment: string) => failure(404, "not_linked", `No Alpaca ${environment} account is linked.`, { environment })
export const RECONNECT_REQUIRED = (environment: string) => failure(409, "reconnect_required", `Alpaca no longer accepts this ${environment} connection. Reconnect it to continue.`, { environment })
