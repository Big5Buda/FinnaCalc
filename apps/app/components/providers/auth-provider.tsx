"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { Session, User } from "@supabase/supabase-js"
import { getSupabase, isSupabaseConfigured } from "@/lib/supabase"
import { AUTH_RETURN_KEY, safeAuthReturn } from "@/lib/auth-return"
import { clearSessionHint, setSessionHint } from "@/lib/session-hint"
import { revokeGoogleAIConsent, setAIConsentAccount } from "@/lib/ai-consent"
import { sessionAssurance, sessionIdentity } from "@/lib/mfa-claims"
import { admittedIdentity, beginFirstFactor, isCurrentAttempt, signOutPending } from "@/lib/auth-admission"

const STILL_SIGNING_OUT = "Still signing you out. Try again in a moment."
import { TotpSession, type MfaApi, type TotpStepSetup } from "@/lib/totp-session"

export { StaleAuthError, type TotpStepSetup } from "@/lib/totp-session"

/**
 * Auth state for the site — the browser twin of the iOS app's
 * Core/Auth/AuthManager.swift: email+password, Sign in with Apple, Google, and
 * a password reset, each followed by a required authenticator-app (TOTP)
 * step. Sessions persist in localStorage and refresh themselves.
 *
 * Every first factor leaves a *provisional* Supabase session (aal1). It is
 * not "signed in": `user` stays null, the session-hint cookie stays cleared,
 * no API call carries its token (lib/supabase.ts), and the only thing it can
 * do is finish the authenticator step or sign out. `status` says which of the
 * four states the browser is in.
 *
 * Supabase serialises its auth calls behind a lock that onAuthStateChange
 * callbacks run inside, so the callback below only reads the session it is
 * handed. Anything that calls Supabase (listing factors, enrolling,
 * verifying) runs from the authenticator step, outside the callback, and is
 * fenced on the session's identity: a sign-out, account switch or new sign-in
 * while a request is in flight makes its result stale, and it is dropped.
 */

export type AuthUser = {
    id: string
    email: string
    /** Display name from user metadata, falling back to the email local part. */
    displayName: string
}

export type AuthStatus = "loading" | "signedOut" | "mfa" | "signedIn"

type SignUpResult = { needsConfirmation: boolean }

type AuthContextValue = {
    user: AuthUser | null
    status: AuthStatus
    /** True until the initial session restore resolves. */
    loading: boolean
    /** A sign-out is still settling; new sign-ins are refused until it does. */
    signingOut: boolean
    /** Whether Supabase credentials are present at all. */
    configured: boolean
    signIn: (email: string, password: string) => Promise<void>
    signUp: (email: string, password: string, name: string) => Promise<SignUpResult>
    signInWithApple: () => Promise<void>
    signInWithGoogle: () => Promise<void>
    resetPassword: (email: string) => Promise<void>
    updatePassword: (password: string) => Promise<void>
    signOut: () => Promise<void>
    deleteAccount: () => Promise<{ requiresAppleRevocation: boolean }>
    /** Authenticator step: what to show for the current provisional session. */
    prepareTotp: () => Promise<TotpStepSetup>
    /** Authenticator step: check a code against a factor and admit the session. */
    verifyTotp: (factorId: string, code: string) => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

function toAuthUser(user: User | null | undefined): AuthUser | null {
    if (!user) return null
    const email = user.email ?? ""
    const metaName =
        (user.user_metadata?.name as string | undefined) ||
        (user.user_metadata?.full_name as string | undefined) ||
        ""
    return {
        id: user.id,
        email,
        displayName: metaName || (email ? email.split("@")[0] : "Your account"),
    }
}

type SessionInput = Pick<Session, "access_token" | "user"> | null | undefined

export function AuthProvider({ children }: { children: ReactNode }) {
    const [user, setUser] = useState<AuthUser | null>(null)
    const [status, setStatus] = useState<AuthStatus>(isSupabaseConfigured ? "loading" : "signedOut")
    const [signingOut, setSigningOut] = useState(false)

    /** Authenticator-step state and race fences; see lib/totp-session.ts. */
    const totpRef = useRef<TotpSession | null>(null)
    if (!totpRef.current) totpRef.current = new TotpSession(() => getSupabase().auth.mfa as unknown as MfaApi)
    const totp = totpRef.current

    /**
     * Synchronous on purpose: called from onAuthStateChange, which must not
     * await Supabase. Sets the hint cookie the middleware gate reads before any
     * caller navigates, but only for an admitted session.
     */
    const applySession = useCallback((session: SessionInput) => {
        const { assurance } = totp.observe(session)
        if (assurance === "verified" && session) {
            const next = toAuthUser(session.user)
            setAIConsentAccount(next?.id ?? null)
            setUser(next)
            // One bit for the marketing site's header — never the session
            // itself; see lib/session-hint.ts.
            setSessionHint()
            setStatus("signedIn")
            return
        }
        setUser(null)
        setAIConsentAccount(null)
        clearSessionHint()
        if (assurance === "expired") {
            // The SDK refreshes an expired token on its own and reports the
            // result here; until then nothing signed-in renders, and the API
            // client attaches nothing (lib/totp-session.ts withdrew admission).
            setStatus("loading")
            return
        }
        setStatus(assurance === "none" ? "signedOut" : "mfa")
    }, [totp])

    useEffect(() => {
        if (!isSupabaseConfigured) return
        const supabase = getSupabase()
        let active = true

        // INITIAL_SESSION delivers the restored session (after any URL code
        // exchange and refresh), so there is no separate getSession() here to
        // resolve late and overwrite a newer event.
        const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
            // No Supabase calls in here: see the note at the top of the file.
            if (active) applySession(session)
        })

        return () => {
            active = false
            sub.subscription.unsubscribe()
        }
    }, [applySession])

    const signIn = useCallback(
        async (email: string, password: string) => {
            const attempt = beginFirstFactor()
            if (attempt === null) throw new Error(STILL_SIGNING_OUT)
            const { data, error } = await getSupabase().auth.signInWithPassword({
                email: email.trim(),
                password,
            })
            // Signed out (or started over) while this was in flight: the SDK
            // event decides, and a pending sign-out blocks it.
            if (!isCurrentAttempt(attempt)) return
            if (error) throw new Error(error.message)
            // Provisional until the authenticator step; the form switches to it.
            applySession(data.session)
        },
        [applySession]
    )

    const signUp = useCallback(async (email: string, password: string, name: string): Promise<SignUpResult> => {
        const attempt = beginFirstFactor()
        if (attempt === null) throw new Error(STILL_SIGNING_OUT)
        const { data, error } = await getSupabase().auth.signUp({
            email: email.trim(),
            password,
            options: {
                data: { name: name.trim() },
                emailRedirectTo: `${window.location.origin}/auth/callback`,
            },
        })
        if (!isCurrentAttempt(attempt)) return { needsConfirmation: false }
        if (error) throw new Error(error.message)
        // No session back means Supabase is waiting on email confirmation.
        // A session that is back is provisional, and the form moves on to
        // authenticator setup.
        applySession(data.session)
        return { needsConfirmation: !data.session }
    }, [applySession])

    const oauth = useCallback(async (provider: "apple" | "google") => {
        if (beginFirstFactor() === null) throw new Error(STILL_SIGNING_OUT)
        try { window.sessionStorage.setItem(AUTH_RETURN_KEY, safeAuthReturn(new URLSearchParams(window.location.search).get("next"))) } catch { /* A blocked session store falls back to Home after OAuth. */ }
        const { error } = await getSupabase().auth.signInWithOAuth({
            provider,
            options: { redirectTo: `${window.location.origin}/auth/callback` },
        })
        if (error) throw new Error(error.message)
    }, [])

    const resetPassword = useCallback(async (email: string) => {
        const { error } = await getSupabase().auth.resetPasswordForEmail(email.trim(), {
            redirectTo: `${window.location.origin}/auth/reset`,
        })
        if (error) throw new Error(error.message)
    }, [])

    const updatePassword = useCallback(async (password: string) => {
        // A recovery link alone is a first factor; the reset page asks for the
        // authenticator code before it offers this.
        const { data } = await getSupabase().auth.getSession()
        if (sessionAssurance(data.session) !== "verified" || sessionIdentity(data.session) !== admittedIdentity() || !admittedIdentity()) {
            throw new Error("Enter your authenticator code before choosing a new password.")
        }
        const { error } = await getSupabase().auth.updateUser({ password })
        if (error) throw new Error(error.message)
    }, [])

    /**
     * Local state goes first, so nothing signed-in survives a slow network.
     * The admission block (lib/auth-admission.ts) goes up before the first
     * await: a verification or sign-in that lands while this settles cannot
     * re-admit anything, through the UI or the API client. It comes down only
     * once the SDK reports its local session removed; if even the local
     * removal fails, the block stays and the browser stays signed out.
     */
    const endSession = useCallback(async () => {
        const token = totp.beginSignOut()
        setSigningOut(true)
        revokeGoogleAIConsent()
        clearSessionHint()
        setAIConsentAccount(null)
        setUser(null)
        setStatus("signedOut")
        const supabase = getSupabase()
        let cleared = false
        try {
            const { error } = await supabase.auth.signOut()
            cleared = !error
            if (error) cleared = !(await supabase.auth.signOut({ scope: "local" })).error
        } catch {
            cleared = false
        }
        if (cleared) {
            const { data } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }))
            cleared = !data.session
        }
        totp.settleSignOut(token, cleared)
        setSigningOut(signOutPending())
    }, [totp])

    const signOut = useCallback(async () => {
        await endSession()
    }, [endSession])

    /**
     * Supabase can't delete its own user from the browser (that needs the
     * service-role key), so this calls /api/account/delete, which resolves the
     * user from the Bearer token and deletes them admin-side.
     */
    const deleteAccount = useCallback(async () => {
        const { apiPost } = await import("@/lib/api-client")
        const result = await apiPost<{ deleted: boolean; appleRevocation?: string }>("/api/account/delete")
        if (result.deleted !== true) throw new Error("The server did not confirm account deletion.")
        await endSession()
        return { requiresAppleRevocation: result.appleRevocation === "manual_required" }
    }, [endSession])

    const prepareTotp = useCallback((): Promise<TotpStepSetup> => totp.prepare(), [totp])

    const verifyTotp = useCallback(async (factorId: string, code: string) => {
        const admitted = await totp.verify(factorId, code)
        // Applied here as well as by the MFA_CHALLENGE_VERIFIED event, so the
        // hint cookie exists before the caller navigates.
        applySession(admitted as SessionInput)
    }, [totp, applySession])

    const value = useMemo<AuthContextValue>(
        () => ({
            user,
            status,
            loading: status === "loading",
            signingOut,
            configured: isSupabaseConfigured,
            signIn,
            signUp,
            signInWithApple: () => oauth("apple"),
            signInWithGoogle: () => oauth("google"),
            resetPassword,
            updatePassword,
            signOut,
            deleteAccount,
            prepareTotp,
            verifyTotp,
        }),
        [user, status, signingOut, signIn, signUp, oauth, resetPassword, updatePassword, signOut, deleteAccount, prepareTotp, verifyTotp]
    )

    return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
    const ctx = useContext(AuthContext)
    if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>")
    return ctx
}
