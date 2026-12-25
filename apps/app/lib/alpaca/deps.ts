import { randomUUID } from "node:crypto"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { isAlpacaPaperPreviewDestination, readAlpacaPaperPreview, type AlpacaConfig, type DirectPaperCredential } from "./config"
import { newOAuthState } from "./crypto"
import type { FetchLike } from "./http"
import { createSupabaseAlpacaStore, type AlpacaStore } from "./store"

/** Injected boundaries, so tests replace HTTP, storage and identity. */
export interface AlpacaDeps {
    config: AlpacaConfig | null
    paperTestOwner?: string
    directPaper?: DirectPaperCredential | null
    store: AlpacaStore | null
    fetch: FetchLike
    verifyUser(req: Request): Promise<string | null>
    newId(): string
    newState(): string
}

export function defaultAlpacaDeps(req: Request): AlpacaDeps {
    const preview = readAlpacaPaperPreview(req.url)
    return {
        config: preview?.config ?? null,
        paperTestOwner: preview?.storageOwnerId,
        directPaper: preview?.directPaper,
        store: preview ? createSupabaseAlpacaStore({
            NEXT_PUBLIC_SUPABASE_URL: preview.storageURL,
            SUPABASE_SERVICE_ROLE_KEY: preview.storageKey,
        }) : null,
        fetch: (input, init) => {
            if (!preview || !isAlpacaPaperPreviewDestination(input, init.method)) {
                throw new Error("Alpaca paper preview destination unavailable")
            }
            return fetch(input, init)
        },
        verifyUser: async (req) => {
            if (!preview) return null
            const userId = await verifiedAppUserId(req)
            return userId?.toLowerCase() === preview.ownerId ? preview.storageOwnerId : null
        },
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
