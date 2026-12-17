import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js"
import { claimsSatisfyTotp } from "./mfa-claims"

/**
 * Server-side verification of the app's Supabase access token. Every
 * protected API route resolves its caller through here; none reads identity
 * from anywhere else.
 *
 * The SnapTrade session cookie alone must not authorize access to a brokerage
 * link — it's a long-lived client-held credential (see lib/snaptrade.ts).
 * Brokerage routes additionally require a signed-in FinnaCalc user: the
 * caller's access token is verified against Supabase, so a stolen cookie
 * can't read an account and signing out of the app ends that access.
 *
 * Authenticator-app (TOTP) enforcement. With FINNACALC_REQUIRE_TOTP_MFA=true
 * (server-only; never NEXT_PUBLIC_) a token is admitted only when the same
 * token passes both checks Supabase supports:
 *   - getUser(token): the Auth server confirms the token and that its user
 *     still exists, as before;
 *   - getClaims(token): the signature is verified (locally against the
 *     project's published signing keys, or through getUser for a symmetric
 *     key) and the claims returned are trusted;
 * and the verified claims name the same subject, the `authenticated` role,
 * assurance level aal2 and an `amr` entry with method "totp". A provisional
 * aal1 session (after password, Apple, Google or an email link, before the
 * authenticator step) is refused like a missing token. Nothing the caller
 * sends besides the Bearer token is consulted: no header, query or cookie can
 * vouch for a second factor.
 *
 * The flag defaults off so installed iOS builds that predate TOTP keep their
 * access until the owner turns it on; see docs/deploying.md for the order.
 *
 * Verification uses the public anon key by default (validating a JWT needs no
 * service-role privileges). Routes that already hold an admin client may pass
 * it instead; the checks are identical.
 */

export function totpRequired(): boolean {
    return process.env.FINNACALC_REQUIRE_TOTP_MFA === "true"
}

function bearerToken(req: Request): string {
    const authHeader = req.headers.get("authorization") ?? ""
    return authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
}

type AuthVerifier = Pick<SupabaseClient["auth"], "getUser" | "getClaims">

function anonVerifier(): { auth: AuthVerifier } | null {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    if (!url || !anonKey) return null
    return createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } })
}

/** The verified caller, or null when the request must be treated as signed out. */
export async function verifiedAppUser(req: Request, client?: { auth: AuthVerifier }): Promise<User | null> {
    const token = bearerToken(req)
    if (!token) return null
    try {
        const verifier = client ?? anonVerifier()
        if (!verifier) return null
        const { data, error } = await verifier.auth.getUser(token)
        const user = data?.user
        if (error || !user?.id) return null
        if (!totpRequired()) return user

        const verified = await verifier.auth.getClaims(token)
        if (verified.error || !verified.data?.claims) return null
        return claimsSatisfyTotp(verified.data.claims, user.id) ? user : null
    } catch {
        // Never log the token or the verifier's error, which can echo it.
        return null
    }
}

export async function verifiedAppUserId(req: Request): Promise<string | null> {
    return (await verifiedAppUser(req))?.id ?? null
}
