"use client"

import { useRouter } from "next/navigation"
import { useState, type FormEvent } from "react"
import { Loader2 } from "lucide-react"
import { useAuth } from "@/components/providers/auth-provider"
import { Button, Notice } from "@/components/ui/primitives"
import { AuthSplit } from "@/components/auth/auth-split"
import { TotpStep } from "@/components/auth/totp-step"

/**
 * Where the password-reset email lands. Supabase signs the visitor in from the
 * link's token, but only provisionally: the email link is a first factor, so
 * the authenticator step comes first and the new-password form appears only
 * for an admitted session.
 */
export default function ResetPasswordPage() {
    const { status, updatePassword } = useAuth()
    const router = useRouter()
    const [password, setPassword] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [done, setDone] = useState(false)
    const [working, setWorking] = useState(false)

    async function onSubmit(event: FormEvent) {
        event.preventDefault()
        setError(null)
        setWorking(true)
        try {
            await updatePassword(password)
            setDone(true)
            setTimeout(() => router.replace("/"), 1200)
        } catch (err) {
            setError(err instanceof Error ? err.message : "Couldn't update your password.")
        }
        setWorking(false)
    }

    if (status === "mfa") {
        return (
            <AuthSplit>
                <TotpStep purpose="reset" onAdmitted={() => {}} onSignedOut={() => router.replace("/sign-in")} />
            </AuthSplit>
        )
    }

    if (status !== "signedIn" && !done) {
        return (
            <AuthSplit>
                <div className="flex flex-col items-center gap-3 text-center">
                    <p className="text-lg font-semibold text-foreground">
                        {status === "loading" ? "Checking your reset link…" : "That reset link has expired"}
                    </p>
                    {status === "signedOut" && (
                        <a href="/sign-in" className="text-sm font-semibold text-primary">
                            Back to sign in
                        </a>
                    )}
                </div>
            </AuthSplit>
        )
    }

    return (
        <AuthSplit>
            <div className="flex flex-col gap-4">
            <h1 className="text-center text-2xl font-bold tracking-tight text-foreground">
                Choose a new password
            </h1>

            <form onSubmit={onSubmit} className="flex flex-col gap-3">
                <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="New password (min. 6 characters)"
                    autoComplete="new-password"
                    className="h-11 w-full rounded-md border border-input bg-background px-3.5 text-base text-foreground  transition placeholder:text-muted-foreground focus:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                />
                {error && <Notice tone="error">{error}</Notice>}
                {done && <Notice tone="info">Password updated. Taking you back…</Notice>}
                <Button size="lg" type="submit" disabled={working || password.length < 6}>
                    {working && <Loader2 className="h-4 w-4 animate-spin" />}
                    Update password
                </Button>
            </form>
            </div>
        </AuthSplit>
    )
}
