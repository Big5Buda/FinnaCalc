import {
    freshTotpLabel, normalizeTotpCode, qrImageSource, sessionAssurance, sessionIdentity, verifiedTotpFactors,
    type SessionAssurance, type TotpFactorChoice,
} from "@/lib/mfa-claims"
import { admissionBlocked, admitSession, beginSignOut, finishSignOut, withdrawAdmission } from "@/lib/auth-admission"

/**
 * The browser's authenticator-step state, kept out of React so the race
 * fences can be tested directly.
 *
 * `identity` is the user:session pair the UI currently reflects. Every
 * Supabase call made for the step captures it first and re-checks it after
 * each await; if a sign-out, account switch or new sign-in changed it in the
 * meantime, the result is stale and is thrown away. The verified token that
 * comes back must also carry the same identity, so a proof can never admit a
 * different account or session than the one that asked for it.
 *
 * Setup material (QR, key, URI) is held here in memory for the session that
 * requested it, so a remount or retry reuses the same pending factor rather
 * than leaving more behind. It is dropped on identity change, sign-out or
 * success, and never logged or stored. Factors are never unenrolled: a
 * pending factor may belong to setup in progress on another device, GoTrue
 * expires abandoned ones itself, and verified factors are removed only by
 * support (docs/deploying.md).
 */

export type TotpStepSetup =
    | { kind: "challenge"; factors: TotpFactorChoice[] }
    /** Verified factors exist but none is an authenticator app (e.g. a retired SMS factor). */
    | { kind: "unsupported" }
    | { kind: "enroll"; factorId: string; qrSrc: string | null; secret: string; uri: string }

type AuthErrorLike = { code?: string; status?: number; message?: string } | null | undefined
type Result<T> = { data: T | null; error: AuthErrorLike }
type FactorRow = { id: string; factor_type: string; status: string; friendly_name?: string; created_at?: string }
type SessionInput = { access_token?: unknown; user?: { id?: unknown } | null } | null | undefined

/** The slice of supabase.auth.mfa this needs. */
export type MfaApi = {
    listFactors(): Promise<Result<{ all: FactorRow[] }>>
    enroll(params: { factorType: "totp"; issuer?: string; friendlyName?: string }): Promise<Result<{ id: string; totp: { qr_code: string; secret: string; uri: string } }>>
    challenge(params: { factorId: string }): Promise<Result<{ id: string }>>
    verify(params: { factorId: string; challengeId: string; code: string }): Promise<Result<{ access_token: string; user: { id: string } }>>
}

/** The session changed while an authenticator request was in flight. */
export class StaleAuthError extends Error {
    constructor() {
        super("Your sign-in changed in another tab or window. Start again.")
        this.name = "StaleAuthError"
    }
}

/**
 * Supabase errors as plain sentences. Never echoes the code, secret or token,
 * and the raw error is never logged.
 */
export function totpErrorMessage(error: AuthErrorLike): string {
    const code = error?.code ?? ""
    if (code === "mfa_verification_failed" || code === "invalid_credentials" || /invalid totp/i.test(error?.message ?? "")) {
        return "That code didn’t match. Check that your device’s clock is set automatically, then enter the newest code."
    }
    if (code === "mfa_challenge_expired") return "That attempt expired. Enter a fresh code."
    if (code === "over_request_rate_limit" || code === "too_many_enrolled_mfa_factors" || error?.status === 429) {
        return "Too many attempts. Wait a few minutes, then try again."
    }
    if (code === "mfa_totp_enroll_not_enabled" || code === "mfa_totp_verify_not_enabled" || code === "mfa_factor_not_found") {
        return "Authenticator sign-in isn’t available right now. Please try again later."
    }
    if (code === "session_not_found" || code === "session_expired" || error?.status === 401) {
        return "Your sign-in expired. Start again."
    }
    return "Couldn’t check the code. Please try again."
}

export class TotpSession {
    private current = ""
    private enrolled: { identity: string; setup: Extract<TotpStepSetup, { kind: "enroll" }> } | null = null
    private preparing: { identity: string; promise: Promise<TotpStepSetup> } | null = null

    constructor(
        private readonly mfa: () => MfaApi,
        private readonly label: () => string = freshTotpLabel,
    ) {}

    get identity(): string { return this.current }

    /**
     * Records the session the UI now reflects and whether it is admitted.
     * Synchronous and free of Supabase calls, so it is safe inside
     * onAuthStateChange. While a sign-out is settling (lib/auth-admission.ts)
     * every session the SDK reports, including one a late verification just
     * saved, is treated as no session at all.
     */
    observe(session: SessionInput): { assurance: SessionAssurance; identity: string } {
        if (admissionBlocked()) {
            this.clear()
            withdrawAdmission()
            return { assurance: "none", identity: "" }
        }
        const raw = sessionAssurance(session)
        const identity = sessionIdentity(session)
        if (identity !== this.current) {
            this.current = identity
            this.enrolled = null
            this.preparing = null
        }
        const assurance: SessionAssurance = identity ? raw : raw === "none" ? "none" : "provisional"
        // An expired token is withdrawn too: the API client attaches nothing
        // until the SDK's refresh reports a verified token for this identity
        // (the refresh notifies before getSession() resolves, so a request
        // that triggered the refresh sees the re-admission).
        if (assurance === "verified") admitSession(identity)
        else withdrawAdmission()
        return { assurance, identity }
    }

    private clear(): void {
        this.current = ""
        this.enrolled = null
        this.preparing = null
    }

    /**
     * Sign-out, synchronously: every in-flight request becomes stale, setup
     * is dropped, and admission is blocked until `settleSignOut`.
     */
    beginSignOut(): number {
        this.clear()
        return beginSignOut()
    }

    /** Lifts the block only once the SDK confirmed its local session is gone. */
    settleSignOut(token: number, cleared: boolean): void {
        finishSignOut(token, cleared)
    }

    private fence(identity: string): void {
        if (this.current !== identity) throw new StaleAuthError()
    }

    prepare(): Promise<TotpStepSetup> {
        const identity = this.current
        if (!identity) return Promise.reject(new StaleAuthError())
        if (this.preparing?.identity === identity) return this.preparing.promise

        const promise = (async (): Promise<TotpStepSetup> => {
            const listed = await this.mfa().listFactors()
            this.fence(identity)
            if (listed.error || !listed.data) throw new Error(totpErrorMessage(listed.error))
            const factors = verifiedTotpFactors(listed.data.all)
            if (factors.length > 0) return { kind: "challenge", factors }
            // GoTrue will not enroll a new factor at aal1 beside a verified
            // one, and FinnaCalc no longer accepts SMS or other non-TOTP
            // factors, so this account needs support rather than a dead end.
            if (listed.data.all.some((f) => f.status === "verified")) return { kind: "unsupported" }

            if (this.enrolled?.identity === identity) return this.enrolled.setup
            const enrolled = await this.mfa().enroll({ factorType: "totp", issuer: "FinnaCalc", friendlyName: this.label() })
            this.fence(identity)
            if (enrolled.error || !enrolled.data) throw new Error(totpErrorMessage(enrolled.error))
            const setup: TotpStepSetup = {
                kind: "enroll",
                factorId: enrolled.data.id,
                qrSrc: qrImageSource(enrolled.data.totp.qr_code),
                secret: enrolled.data.totp.secret,
                uri: enrolled.data.totp.uri,
            }
            this.enrolled = { identity, setup }
            return setup
        })()
        this.preparing = { identity, promise }
        // A failed preparation may be retried; a successful one is reused.
        promise.catch(() => { if (this.preparing?.promise === promise) this.preparing = null })
        return promise
    }

    /**
     * Challenges and verifies one factor. Resolves with the admitted session
     * (for the caller to apply before navigating) only when it is aal2 + TOTP
     * and belongs to the same user and session that asked.
     */
    async verify(factorId: string, rawCode: string): Promise<{ access_token: string; user: { id: string } }> {
        const identity = this.current
        if (!identity) throw new StaleAuthError()
        const code = normalizeTotpCode(rawCode)
        if (!code) throw new Error("Enter the six-digit code from your authenticator app.")

        const challenge = await this.mfa().challenge({ factorId })
        this.fence(identity)
        if (challenge.error || !challenge.data) throw new Error(totpErrorMessage(challenge.error))
        const verified = await this.mfa().verify({ factorId, challengeId: challenge.data.id, code })
        this.fence(identity)
        if (verified.error || !verified.data) throw new Error(totpErrorMessage(verified.error))

        const admitted = { access_token: verified.data.access_token, user: verified.data.user }
        if (sessionIdentity(admitted) !== identity) throw new StaleAuthError()
        if (sessionAssurance(admitted) !== "verified") throw new Error(totpErrorMessage(null))
        this.enrolled = null
        this.preparing = null
        return admitted
    }
}
