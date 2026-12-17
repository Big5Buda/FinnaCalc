"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { isSupabaseConfigured } from "@/lib/supabase"
import { AUTH_RETURN_KEY, safeAuthReturn } from "@/lib/auth-return"
import { AuthSplit } from "@/components/auth/auth-split"
import { TotpStep } from "@/components/auth/totp-step"
import { useAuth } from "@/components/providers/auth-provider"

/**
 * OAuth / email-confirmation landing. The Supabase client is configured with
 * detectSessionInUrl, so it exchanges the code in the URL for a session on
 * load. That session is provisional: Apple, Google and an email link are each
 * a first factor, so this page asks for the authenticator step (setup on a
 * first visit) before sending the visitor on. AuthProvider owns the session;
 * this page only reacts to its status.
 */
export default function AuthCallbackPage() {
    const router = useRouter()
    const { status } = useAuth()
    const [urlError, setUrlError] = useState<string | null>(null)
    const [next, setNext] = useState<string | null>(null)

    useEffect(() => {
        const params = new URLSearchParams(window.location.hash.replace(/^#/, ""))
        setUrlError(new URL(window.location.href).searchParams.get("error_description") ?? params.get("error_description"))
        let target = "/"
        try { target = safeAuthReturn(window.sessionStorage.getItem(AUTH_RETURN_KEY)); window.sessionStorage.removeItem(AUTH_RETURN_KEY) } catch { }
        setNext(target)
    }, [])

    useEffect(() => {
        // AuthProvider set the hint cookie before reporting signedIn, so the
        // middleware gate lets this navigation through.
        if (status === "signedIn" && next) router.replace(next)
    }, [status, next, router])

    const error = !isSupabaseConfigured
        ? "Accounts aren’t configured yet."
        : urlError ?? (status === "signedOut" ? "That sign-in link has expired. Please try again." : null)

    return (
        <AuthSplit>
            {status === "mfa" && !urlError ? (
                <TotpStep onAdmitted={() => router.replace(next ?? "/")} onSignedOut={() => router.replace("/sign-in")} />
            ) : (
                <div className="flex flex-col items-center gap-3 text-center">
                    <p className="text-lg font-semibold text-foreground">
                        {error ? "Sign-in didn’t finish" : "Signing you in…"}
                    </p>
                    {error && <p className="text-sm text-muted-foreground">{error}</p>}
                    {error && (
                        <a href="/sign-in" className="text-sm font-semibold text-primary">
                            Back to sign in
                        </a>
                    )}
                </div>
            )}
        </AuthSplit>
    )
}
