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


export const ALPACA_PAPER_TEST_BRANCH = "codex/alpaca-paper-testing"
export const DIRECT_PAPER_CREDENTIAL = "paper-api-key"
export interface DirectPaperCredential {
    accountId: string
    keyId: string
    secret: string
}

const TEST_OWNER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readDirectPaperCredential(value: string | undefined): DirectPaperCredential | null {
    if (!value) return null
    try {
        const { accountId, keyId, secret } = JSON.parse(value)
        if (typeof accountId !== "string" || !TEST_OWNER_ID.test(accountId)
            || typeof keyId !== "string" || !/^[A-Za-z0-9_-]{10,128}$/.test(keyId)
            || typeof secret !== "string" || !/^[A-Za-z0-9_+/=-]{16,256}$/.test(secret)) return null
        return { accountId, keyId, secret }
    } catch {
        return null
    }
}

export function readAlpacaPaperPreview(requestURL: string, env: Record<string, string | undefined> = process.env) {
    if (env.VERCEL_ENV !== "preview" || env.VERCEL_GIT_COMMIT_REF !== ALPACA_PAPER_TEST_BRANCH
        || env.ALPACA_PAPER_TEST_ENABLED !== "true") return null

    const ownerId = env.ALPACA_PAPER_TEST_OWNER_ID?.trim().toLowerCase()
    const branchHost = env.VERCEL_BRANCH_URL
    const storageOwnerId = env.ALPACA_PAPER_TEST_STORE_OWNER_ID?.trim().toLowerCase()
    const storageURL = env.ALPACA_PAPER_TEST_STORE_URL?.trim().replace(/\/$/, "")
    const storageKey = env.ALPACA_PAPER_TEST_STORE_SERVICE_ROLE_KEY?.trim()
    const nativeAuthURL = env.NEXT_PUBLIC_SUPABASE_URL?.trim().replace(/\/$/, "")
    if (!ownerId || !TEST_OWNER_ID.test(ownerId) || !branchHost || !branchHost.endsWith(".vercel.app")
        || !storageOwnerId || !TEST_OWNER_ID.test(storageOwnerId) || !storageKey || !nativeAuthURL
        || !storageURL || !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(storageURL)) return null
    try {
        if (storageURL === new URL(nativeAuthURL).origin) return null
    } catch {
        return null
    }

    const config = readAlpacaConfig(env)
    const origin = new URL(requestURL).origin
    const permittedOrigins = [`https://${branchHost}`, "https://alpaca-paper-test.finnacalc.com"]
    if (!config || !permittedOrigins.includes(origin)
        || config.redirectUri !== origin + ALPACA_CALLBACK_PATH) return null
    const directPaper = readDirectPaperCredential(env.ALPACA_PAPER_TEST_DIRECT_CREDENTIAL)
    return { ownerId, config, storageOwnerId, storageURL, storageKey, directPaper }
}

export function isAlpacaPaperPreviewDestination(input: string, method: string | undefined): boolean {
    const url = new URL(input)
    return (method === "POST" && input === ALPACA_TOKEN_URL)
        || (url.origin === ALPACA_API_ORIGINS.paper && url.pathname.startsWith("/v2/")
            && (method === "GET" || (method === "POST" && url.pathname === "/v2/orders")))
}
