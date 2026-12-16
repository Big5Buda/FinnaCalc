/**
 * Alpaca Connect configuration. Every value is fixed here or read from the
 * server environment; nothing is ever taken from a request.
 *
 *   ALPACA_OAUTH_CLIENT_ID        OAuth app client id (Alpaca dashboard → OAuth Apps)
 *   ALPACA_OAUTH_CLIENT_SECRET    OAuth app client secret
 *   ALPACA_OAUTH_REDIRECT_URI     https://<app origin>/api/alpaca/connect/callback,
 *                                 registered verbatim on the OAuth app
 *   ALPACA_TOKEN_ENCRYPTION_KEY   base64 of 32 random bytes (AES-256-GCM key for
 *                                 stored access tokens), e.g. `openssl rand -base64 32`
 *
 * plus NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the store.
 * Any missing or malformed value disables every Alpaca route (fail closed).
 */

export type AlpacaEnvironment = "paper" | "live"
export const ALPACA_ENVIRONMENTS: readonly AlpacaEnvironment[] = ["paper", "live"]

export function isAlpacaEnvironment(value: unknown): value is AlpacaEnvironment {
    return value === "paper" || value === "live"
}

/** Trading API origins. Paper and live are separate hosts; a token is only
 * ever sent to the origin of the environment it was granted for. */
export const ALPACA_API_ORIGINS: Readonly<Record<AlpacaEnvironment, string>> = Object.freeze({
    paper: "https://paper-api.alpaca.markets",
    live: "https://api.alpaca.markets",
})
export const ALPACA_AUTHORIZE_URL = "https://app.alpaca.markets/oauth/authorize"
export const ALPACA_TOKEN_URL = "https://api.alpaca.markets/oauth/token"

/** Scope requested per environment. Live requests no scope at all: Alpaca
 * grants read-only access by default, and `trading`/`account:write` are the
 * write scopes. */
export const ALPACA_REQUESTED_SCOPE: Readonly<Record<AlpacaEnvironment, string | null>> = Object.freeze({
    paper: "trading",
    live: null,
})

/** The fixed app callback the native client's authentication session waits for. */
export const ALPACA_APP_CALLBACK = "finnacalc://alpaca-connect"
export const ALPACA_CALLBACK_PATH = "/api/alpaca/connect/callback"
export const ALPACA_ATTEMPT_TTL_SECONDS = 600

export interface AlpacaConfig {
    clientId: string
    clientSecret: string
    redirectUri: string
    encryptionKey: Buffer
}

export function readAlpacaConfig(env: Record<string, string | undefined> = process.env): AlpacaConfig | null {
    const clientId = env.ALPACA_OAUTH_CLIENT_ID?.trim()
    const clientSecret = env.ALPACA_OAUTH_CLIENT_SECRET?.trim()
    const redirectUri = env.ALPACA_OAUTH_REDIRECT_URI?.trim()
    const keyText = env.ALPACA_TOKEN_ENCRYPTION_KEY?.trim()
    if (!clientId || !clientSecret || !redirectUri || !keyText) return null
    if (!validRedirectUri(redirectUri)) return null
    if (!/^[A-Za-z0-9+/]{43}=$/.test(keyText)) return null
    const encryptionKey = Buffer.from(keyText, "base64")
    if (encryptionKey.length !== 32) return null
    return { clientId, clientSecret, redirectUri, encryptionKey }
}

function validRedirectUri(value: string): boolean {
    try {
        const url = new URL(value)
        return url.protocol === "https:" && url.pathname === ALPACA_CALLBACK_PATH
            && url.search === "" && url.hash === "" && url.username === "" && url.password === ""
            && url.toString() === value
    } catch {
        return false
    }
}
