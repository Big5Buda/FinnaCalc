/**
 * What "signed in" means for FinnaCalc accounts: a Supabase session at
 * assurance level aal2 whose authentication methods include an authenticator
 * app (TOTP) factor. Shared by the browser (which decides whether a session is
 * admitted or still provisional) and the server (which decides whether a
 * verified token may reach a protected endpoint).
 *
 * Pure and dependency-free on purpose. Nothing here verifies a signature: the
 * browser uses it only to decide what to render and whether to attach its own
 * token, and the server only calls it on claims that Supabase already verified
 * (see lib/supabase-auth.ts).
 */

export const TOTP_AMR_METHOD = "totp"

type ClaimsLike = { sub?: unknown; aal?: unknown; amr?: unknown; role?: unknown; session_id?: unknown }

/**
 * True when an `amr` claim records a TOTP verification, in the shape GoTrue
 * actually issues: an array of `{ method, timestamp }` objects. Only the exact
 * method "totp" with a positive numeric timestamp counts. Phone/SMS factors
 * ("mfa/phone"), passkeys, near-misses such as "mfa/totp", and the bare string
 * form a custom hook could emit are all refused, matching the iOS client.
 */
export function amrHasTotp(amr: unknown): boolean {
    if (!Array.isArray(amr)) return false
    return amr.some((entry) => {
        if (typeof entry !== "object" || entry === null) return false
        const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown }
        return method === TOTP_AMR_METHOD && typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0
    })
}

/**
 * True only for claims of an admitted session belonging to `userId`: the
 * subject matches, the role is a signed-in user, the session id is present,
 * the level is aal2 and a TOTP factor was used. Anything missing or malformed
 * fails closed.
 */
export function claimsSatisfyTotp(claims: unknown, userId: string): boolean {
    if (!claims || typeof claims !== "object" || !userId) return false
    const c = claims as ClaimsLike
    return c.sub === userId && c.role === "authenticated" &&
        typeof c.session_id === "string" && c.session_id.length > 0 &&
        c.aal === "aal2" && amrHasTotp(c.amr)
}

/**
 * Reads a JWT payload without verifying it. Browser-side display decisions
 * only; never use the result to authorize anything on the server.
 */
export function unverifiedJwtPayload(token: unknown): Record<string, unknown> | null {
    if (typeof token !== "string") return null
    const parts = token.split(".")
    if (parts.length !== 3 || !parts[1]) return null
    try {
        const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
        const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
        const binary = atob(padded)
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
        const payload: unknown = JSON.parse(new TextDecoder().decode(bytes))
        return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null
    } catch {
        return null
    }
}

export type SessionAssurance = "none" | "expired" | "provisional" | "verified"

type SessionLike = { access_token?: unknown; user?: { id?: unknown } | null } | null | undefined

/**
 * Classifies a browser session.
 *   - "none": no session.
 *   - "expired": the access token has expired and the SDK has not refreshed it
 *     yet. Not admitted: nothing signed-in renders and no token is attached
 *     until a refresh produces a current token (or fails and signs out).
 *   - "provisional": a first factor passed (password, Apple, Google, email or
 *     recovery link) but not the authenticator step, or the token is
 *     unreadable, belongs to another user, or lacks a session id.
 *   - "verified": aal2 with a TOTP factor, for this user and session.
 */
export function sessionAssurance(session: SessionLike, nowSeconds = Date.now() / 1000): SessionAssurance {
    if (!session || typeof session.access_token !== "string" || !session.access_token) return "none"
    const payload = unverifiedJwtPayload(session.access_token)
    const userId = typeof session.user?.id === "string" ? session.user.id : ""
    if (!payload || !userId) return "provisional"
    if (typeof payload.exp !== "number" || payload.exp <= nowSeconds) return "expired"
    return claimsSatisfyTotp(payload, userId) ? "verified" : "provisional"
}

/**
 * Identity of a session for race fences: changes on account switch and on a
 * new sign-in, but not when the same session refreshes its token or is
 * promoted from aal1 to aal2. Empty when either half is unknown; callers treat
 * an empty identity as "no proof can be bound to this".
 */
export function sessionIdentity(session: SessionLike): string {
    if (!session || typeof session.access_token !== "string") return ""
    const payload = unverifiedJwtPayload(session.access_token)
    const userId = typeof session.user?.id === "string" ? session.user.id : ""
    const sessionId = typeof payload?.session_id === "string" ? payload.session_id : ""
    if (!userId || !sessionId || payload?.sub !== userId) return ""
    return `${userId}:${sessionId}`
}

type FactorLike = { id?: unknown; factor_type?: unknown; status?: unknown; friendly_name?: unknown; created_at?: unknown }

export type TotpFactorChoice = { id: string; label: string }

/**
 * Verified authenticator-app factors to challenge, oldest first. More than one
 * means the person set up several devices; the step offers a chooser rather
 * than guessing. Phone factors and unverified factors never appear here.
 *
 * Unverified factors are deliberately left alone: another device may be in
 * the middle of its own setup, and GoTrue expires abandoned unverified factors
 * itself. The browser never unenrolls a factor.
 */
export function verifiedTotpFactors(factors: readonly FactorLike[] | null | undefined): TotpFactorChoice[] {
    return (factors ?? [])
        .filter((f) => f.factor_type === "totp" && f.status === "verified" && typeof f.id === "string" && f.id)
        .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))
        .map((f, index) => ({
            id: f.id as string,
            label: typeof f.friendly_name === "string" && f.friendly_name.trim() ? f.friendly_name.trim() : `Authenticator ${index + 1}`,
        }))
}

/**
 * A label for a new factor. GoTrue requires friendly names to be unique per
 * account, and a pending setup from an earlier visit or another device may
 * still hold an older name, so each setup gets a fresh suffix.
 */
export function freshTotpLabel(random: () => number = Math.random): string {
    const suffix = Math.floor(random() * 0x1000000).toString(16).padStart(6, "0")
    return `FinnaCalc web ${suffix}`
}

/** A six-digit authenticator code, after stripping spaces a user may paste. */
export function normalizeTotpCode(input: string): string | null {
    const code = input.replace(/\s+/g, "")
    return /^\d{6}$/.test(code) ? code : null
}

/**
 * The enrollment QR as an <img> source. Supabase returns an SVG document,
 * prefixed by the SDK with an unencoded data-URL header. The markup is
 * re-encoded so it can only ever be an image (an <img> never runs script and
 * never fetches subresources), and anything that is not plainly an SVG is
 * refused, in which case the setup falls back to the manual key alone.
 */
export function qrImageSource(qrCode: unknown): string | null {
    if (typeof qrCode !== "string") return null
    let svg = qrCode.trim()
    const prefix = /^data:image\/svg\+xml(?:;[a-z0-9=-]+)*,/i.exec(svg)
    if (prefix) {
        svg = svg.slice(prefix[0].length)
        if (/^%3c/i.test(svg)) {
            try { svg = decodeURIComponent(svg) } catch { return null }
        }
    }
    svg = svg.trim()
    if (!/^(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(svg) || !/<\/svg>\s*$/i.test(svg)) return null
    if (svg.length > 100_000) return null
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** The manual key, grouped in fours for reading aloud or typing. */
export function groupSecret(secret: string): string {
    return secret.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ")
}
