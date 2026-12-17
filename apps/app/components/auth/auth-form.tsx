"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useState, type FormEvent } from "react"
import { Eye, EyeOff, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { useAuth } from "@/components/providers/auth-provider"
import { safeAuthReturn } from "@/lib/auth-return"
import { setSessionHint } from "@/lib/session-hint"
import { TotpStep } from "@/components/auth/totp-step"

/**
 * The sign-in / sign-up card — the web port of Features/Auth/AuthView.swift
 * (email + password with a name on sign-up, needs-confirmation handling, Sign
 * in with Apple, Google, and a password reset), laid out as the card that sits
 * on the right of the split-screen auth page.
 *
 * New passwords must be at least 10 characters. Supabase's own floor is 6, so
 * this is enforced here on sign-up only: an existing account created under the
 * old rule still signs in with the password it has, which is the whole point of
 * not enforcing it on the sign-in side.
 *
 * Every first factor here (password, a new account without email
 * confirmation, Apple, Google) leaves a provisional session; while one exists
 * the card shows the authenticator step instead, and only an admitted session
 * leaves this page.
 */
const MIN_NEW_PASSWORD = 10

export function AuthForm({ mode }: { mode: "signIn" | "signUp" }) {
    const { user, status, signingOut, configured, signIn, signUp, signInWithApple, signInWithGoogle, resetPassword } = useAuth()
    const router = useRouter()
    /**
     * Where to go once authenticated. Read from the URL after mount rather than
     * through useSearchParams: that hook forces the whole card behind a Suspense
     * boundary, which left the page rendering an empty panel until hydration.
     * Nothing here needs the value before then.
     */
    const [next, setNext] = useState("/")
    useEffect(() => {
        const target = new URLSearchParams(window.location.search).get("next")
        setNext(safeAuthReturn(target))
    }, [])

    const [name, setName] = useState("")
    const [email, setEmail] = useState("")
    const [password, setPassword] = useState("")
    const [showPassword, setShowPassword] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [info, setInfo] = useState<string | null>(null)
    const [working, setWorking] = useState(false)

    /**
     * Someone who is already signed in has nothing to do here.
     *
     * Re-arming the hint cookie first makes this page self-healing. The gate in
     * middleware.ts reads that cookie, and it can outlive or predecease the
     * real session — it expires at 30 days while Supabase refreshes itself, and
     * clearing site data drops one without the other. Whenever that happened,
     * the gate sent the user here, this effect sent them back, and the two
     * bounced forever. Setting the cookie before redirecting means arriving
     * here with a live session repairs the mismatch instead of looping on it.
     */
    useEffect(() => {
        if (!user) return
        setSessionHint()
        router.replace(next)
    }, [user, next, router])

    const passwordLongEnough = mode === "signIn" || password.length >= MIN_NEW_PASSWORD
    const canSubmit = email.trim() !== "" && password !== "" && passwordLongEnough

    async function onSubmit(event: FormEvent) {
        event.preventDefault()
        setError(null)
        setInfo(null)
        setWorking(true)
        try {
            // On success the session is provisional and the card switches to
            // the authenticator step; the redirect happens once it admits.
            if (mode === "signIn") {
                await signIn(email, password)
                setPassword("")
            } else {
                const { needsConfirmation } = await signUp(email, password, name)
                setPassword("")
                if (needsConfirmation) {
                    setInfo("Check your email to confirm your account. You’ll set up an authenticator app when you first log in.")
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong. Please try again.")
        }
        setWorking(false)
    }

    async function onOAuth(provider: "apple" | "google") {
        setError(null)
        setInfo(null)
        setWorking(true)
        try {
            await (provider === "apple" ? signInWithApple() : signInWithGoogle())
            // The browser leaves for the provider; nothing further to do here.
        } catch (err) {
            setError(err instanceof Error ? err.message : "Sign-in failed. Please try again.")
            setWorking(false)
        }
    }

    async function onReset() {
        setError(null)
        setInfo(null)
        if (email.trim() === "") {
            setError("Enter your email first, then choose Forgot password.")
            return
        }
        setWorking(true)
        try {
            await resetPassword(email)
            setInfo("Password reset email sent — check your inbox.")
        } catch (err) {
            setError(err instanceof Error ? err.message : "Couldn't send the reset email.")
        }
        setWorking(false)
    }

    if (status === "mfa") {
        return <TotpStep onAdmitted={() => router.replace(next)} />
    }

    return (
        <div className="flex flex-col gap-5">
            <h2 className="text-center text-2xl font-medium tracking-[0.005em] text-foreground">
                {mode === "signIn" ? "Log in" : "Sign up"}
            </h2>

            {!configured && (
                <div className="flex justify-center">
                    <span className="rounded-full bg-secondary px-3 py-1 text-xs font-medium text-muted-foreground">
                        Accounts aren&rsquo;t configured yet
                    </span>
                </div>
            )}

            <form onSubmit={onSubmit} className="flex flex-col gap-3">
                {mode === "signUp" && (
                    <Field
                        label="Preferred name (Optional)"
                        value={name}
                        onChange={setName}
                        autoComplete="name"
                    />
                )}
                <Field
                    label="Email"
                    type="email"
                    value={email}
                    onChange={setEmail}
                    autoComplete="email"
                />
                <Field
                    label="Password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={setPassword}
                    autoComplete={mode === "signUp" ? "new-password" : "current-password"}
                    trailing={
                        <button
                            type="button"
                            onClick={() => setShowPassword((shown) => !shown)}
                            aria-label={showPassword ? "Hide password" : "Show password"}
                            className="text-muted-foreground transition hover:text-foreground"
                        >
                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                    }
                />

                {mode === "signUp" ? (
                    <p
                        className={cn(
                            "text-sm",
                            password !== "" && !passwordLongEnough ? "text-destructive" : "text-muted-foreground"
                        )}
                    >
                        Minimum {MIN_NEW_PASSWORD} characters.
                    </p>
                ) : (
                    <button
                        type="button"
                        onClick={onReset}
                        disabled={working}
                        className="self-start text-sm font-medium text-foreground underline underline-offset-4"
                    >
                        Forgot password?
                    </button>
                )}

                {mode === "signUp" && (
                    <p className="text-xs leading-relaxed text-muted-foreground">
                        By signing up, you agree to FinnaCalc&rsquo;s{" "}
                        <Link href="/terms" className="underline underline-offset-2">
                            Terms of Service
                        </Link>{" "}
                        and{" "}
                        <Link href="/privacy" className="underline underline-offset-2">
                            Privacy Policy
                        </Link>
                        . We email you about your account; we don&rsquo;t sell your address.
                    </p>
                )}

                {error && (
                    <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>
                )}
                {info && (
                    <p className="rounded-md bg-foreground/[0.06] p-3 text-sm text-foreground">{info}</p>
                )}

                <button
                    type="submit"
                    disabled={working || signingOut || !canSubmit || !configured}
                    className="mt-1 inline-flex h-12 items-center justify-center gap-2 rounded-full bg-primary text-base font-semibold text-primary-foreground transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40"
                >
                    {working && <Loader2 className="h-4 w-4 animate-spin" />}
                    {mode === "signIn" ? "Log in" : "Next"}
                </button>
            </form>

            <div className="flex items-center gap-3">
                <span className="h-px flex-1 bg-border" />
                <span className="text-xs text-muted-foreground">or</span>
                <span className="h-px flex-1 bg-border" />
            </div>

            <div className="flex flex-col gap-2.5">
                <OAuthButton label="Continue with Apple" onClick={() => onOAuth("apple")} disabled={working || signingOut || !configured} />
                <OAuthButton label="Continue with Google" onClick={() => onOAuth("google")} disabled={working || signingOut || !configured} />
            </div>

            <p className="text-center text-sm text-muted-foreground">
                {mode === "signIn" ? "New to FinnaCalc?" : "Already have an account?"}{" "}
                <Link
                    href={`${mode === "signIn" ? "/sign-up" : "/sign-in"}?next=${encodeURIComponent(next)}`}
                    className="font-medium text-foreground underline underline-offset-4"
                >
                    {mode === "signIn" ? "Sign up here" : "Log in here"}
                </Link>
            </p>
        </div>
    )
}

/** A field whose label sits inside the control, as on the reference card. */
function Field({
    label,
    value,
    onChange,
    type = "text",
    autoComplete,
    trailing,
}: {
    label: string
    value: string
    onChange: (value: string) => void
    type?: string
    autoComplete?: string
    trailing?: React.ReactNode
}) {
    return (
        <label className="flex h-14 items-center gap-2 rounded-md bg-secondary px-4 transition focus-within:ring-2 focus-within:ring-foreground">
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
                <input
                    type={type}
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                    autoComplete={autoComplete}
                    className="w-full bg-transparent text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                />
            </span>
            {trailing}
        </label>
    )
}

function OAuthButton({
    label,
    onClick,
    disabled,
}: {
    label: string
    onClick: () => void
    disabled: boolean
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className="inline-flex h-12 items-center justify-center rounded-full border border-foreground text-base font-medium text-foreground transition hover:bg-foreground/5 disabled:opacity-40"
        >
            {label}
        </button>
    )
}
