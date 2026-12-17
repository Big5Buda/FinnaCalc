"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { Loader2 } from "lucide-react"
import { useAuth, type TotpStepSetup } from "@/components/providers/auth-provider"
import { groupSecret } from "@/lib/mfa-claims"
import { SUPPORT_EMAIL } from "@/lib/finnabot-scope"

/**
 * The required authenticator-app step, shown inside the auth card after any
 * first factor: password, Apple, Google, an email confirmation link or a
 * password-reset link. Two shapes:
 *
 *   - setup, for an account without a verified authenticator: the QR code
 *     Supabase generated (rendered as an image only), the key behind a
 *     disclosure for setting up on this same device, then the code;
 *   - challenge, for an account with one: just the code, plus a chooser when
 *     the account has more than one authenticator.
 *
 * Left-aligned like a form rather than centred like the log-in card's title,
 * with the auth panel's serif for the one headline and the sans for
 * everything you touch. Colour comes from the same tokens as the card around
 * it; the only literal is the white behind the QR code, which a scanner needs
 * in dark mode too.
 *
 * The secret and the code live in component state and nowhere else: no
 * storage, no logging, no analytics, no remote QR service.
 */
export function TotpStep({ onAdmitted, onSignedOut, purpose = "signIn" }: {
    onAdmitted: () => void
    /** Where to go after "Sign out and use a different account". Stays put when omitted. */
    onSignedOut?: () => void
    purpose?: "signIn" | "reset"
}) {
    const { prepareTotp, verifyTotp, signOut } = useAuth()
    const [setup, setSetup] = useState<TotpStepSetup | null>(null)
    const [factorId, setFactorId] = useState("")
    const [code, setCode] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [preparing, setPreparing] = useState(true)
    const [working, setWorking] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const codeRef = useRef<HTMLInputElement>(null)
    const codeId = useId()
    const hintId = useId()

    useEffect(() => {
        let active = true
        setPreparing(true)
        setError(null)
        prepareTotp()
            .then((next) => {
                if (!active) return
                setSetup(next)
                setFactorId(next.kind === "enroll" ? next.factorId : next.kind === "challenge" ? next.factors[0]?.id ?? "" : "")
            })
            .catch((err: unknown) => {
                if (active) setError(err instanceof Error ? err.message : "Couldn’t start the authenticator step.")
            })
            .finally(() => { if (active) setPreparing(false) })
        return () => { active = false }
    }, [prepareTotp, attempt])

    useEffect(() => {
        if (setup && !preparing) codeRef.current?.focus()
    }, [setup, preparing])

    async function onSubmit(event: FormEvent) {
        event.preventDefault()
        if (!factorId || code.length !== 6) return
        setError(null)
        setWorking(true)
        try {
            await verifyTotp(factorId, code)
            setCode("")
            onAdmitted()
        } catch (err) {
            setCode("")
            setError(err instanceof Error ? err.message : "Couldn’t check the code. Please try again.")
            codeRef.current?.focus()
        }
        setWorking(false)
    }

    async function onCancel() {
        setWorking(true)
        setSetup(null)
        setCode("")
        await signOut().catch(() => {})
        setWorking(false)
        onSignedOut?.()
    }

    const enrolling = setup?.kind === "enroll"
    const unsupported = setup?.kind === "unsupported"
    const heading = !setup
        ? "Two-step sign-in"
        : unsupported
          ? "Contact support to finish signing in."
          : enrolling
            ? "Set up your authenticator app."
            : "Enter your authenticator code."

    return (
        <div className="flex flex-col gap-5 text-left">
            <div className="flex flex-col gap-2">
                <h2 className="font-[family-name:var(--auth-serif)] text-[28px] font-normal leading-[1.16] tracking-[-0.01em] text-foreground">
                    {heading}
                </h2>
                {unsupported && (
                    <p className="text-sm leading-relaxed text-muted-foreground">
                        This account is set up with a second step FinnaCalc no longer accepts, such as text-message codes. Contact{" "}
                        <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium text-foreground underline underline-offset-2">
                            {SUPPORT_EMAIL}
                        </a>{" "}
                        to switch to an authenticator app. We’ll never ask for your password or a code.
                    </p>
                )}
                {setup && !unsupported && (
                    <p className="text-sm leading-relaxed text-muted-foreground">
                        {enrolling
                            ? "FinnaCalc asks for a six-digit code from an authenticator app every time you sign in. Scan this code with any authenticator app that supports time-based codes."
                            : purpose === "reset"
                              ? "Before you choose a new password, enter the six-digit code your authenticator app shows for FinnaCalc."
                              : "Open your authenticator app and enter the six-digit code it shows for FinnaCalc."}
                    </p>
                )}
            </div>

            {preparing && !setup && (
                <p className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status">
                    <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
                    Checking your account…
                </p>
            )}

            {setup?.kind === "enroll" && (
                <div className="flex flex-col gap-3">
                    {setup.qrSrc ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                            src={setup.qrSrc}
                            alt="QR code that adds FinnaCalc to an authenticator app"
                            width={176}
                            height={176}
                            className="h-44 w-44 rounded-md border border-border bg-white p-2"
                        />
                    ) : (
                        <p className="text-sm text-muted-foreground">
                            The QR code couldn’t be shown. Add FinnaCalc with the key below instead.
                        </p>
                    )}
                    <details className="group rounded-md bg-secondary px-4 py-3" open={!setup.qrSrc}>
                        <summary className="cursor-pointer text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            Setting up on this device? Use the key instead
                        </summary>
                        <div className="mt-3 flex flex-col gap-3">
                            <p className="text-xs text-muted-foreground">
                                In your authenticator app, choose to enter a setup key and type or paste this one. Keep it private.
                            </p>
                            <p className="select-all break-all text-base font-medium tabular-nums tracking-[0.08em] text-foreground">
                                {groupSecret(setup.secret)}
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <CopyKey secret={setup.secret} />
                                <a
                                    href={setup.uri}
                                    className="inline-flex h-9 items-center rounded-full border border-border px-4 text-sm font-medium text-foreground transition hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                >
                                    Open in authenticator app
                                </a>
                            </div>
                        </div>
                    </details>
                </div>
            )}

            {setup?.kind === "challenge" && setup.factors.length > 1 && (
                <fieldset className="flex flex-col gap-2">
                    <legend className="mb-1 text-sm font-medium text-foreground">Which authenticator are you using?</legend>
                    {setup.factors.map((factor) => (
                        <label key={factor.id} className="flex items-center gap-2 text-sm text-foreground">
                            <input
                                type="radio"
                                name="totp-factor"
                                value={factor.id}
                                checked={factorId === factor.id}
                                onChange={() => setFactorId(factor.id)}
                                className="h-4 w-4 accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            />
                            {factor.label}
                        </label>
                    ))}
                </fieldset>
            )}

            {setup && !unsupported && (
                <form onSubmit={onSubmit} className="flex flex-col gap-3">
                    <label htmlFor={codeId} className="text-sm font-medium text-foreground">
                        Six-digit code
                    </label>
                    <input
                        ref={codeRef}
                        id={codeId}
                        name="totp-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        spellCheck={false}
                        aria-describedby={hintId}
                        aria-invalid={error ? true : undefined}
                        value={code}
                        onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                        className="h-14 w-[10.5rem] rounded-md bg-secondary px-4 text-2xl font-medium tabular-nums tracking-[0.3em] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground"
                    />
                    <p id={hintId} className="text-xs text-muted-foreground">
                        The code changes every 30 seconds.
                    </p>

                    {error && (
                        <p role="alert" className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>
                    )}

                    <button
                        type="submit"
                        disabled={working || code.length !== 6 || !factorId}
                        className="mt-1 inline-flex h-12 items-center justify-center gap-2 rounded-full bg-primary text-base font-semibold text-primary-foreground transition hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {working && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />}
                        {enrolling ? "Turn on and continue" : "Verify"}
                    </button>
                </form>
            )}

            {!setup && !preparing && error && (
                <div className="flex flex-col gap-3">
                    <p role="alert" className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>
                    <button
                        type="button"
                        onClick={() => setAttempt((n) => n + 1)}
                        className="self-start text-sm font-medium text-foreground underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        Try again
                    </button>
                </div>
            )}

            {setup?.kind === "challenge" && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                    Lost access to your authenticator app? Contact{" "}
                    <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium text-foreground underline underline-offset-2">
                        {SUPPORT_EMAIL}
                    </a>
                    . For your security an authenticator can’t be removed from this screen or by email alone, and we’ll never ask for your password or a code.
                </p>
            )}

            <div className="border-t border-border pt-4">
                <button
                    type="button"
                    onClick={onCancel}
                    disabled={working}
                    className="text-sm font-medium text-foreground underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                >
                    Sign out and use a different account
                </button>
            </div>
        </div>
    )
}

function CopyKey({ secret }: { secret: string }) {
    const [copied, setCopied] = useState(false)
    async function copy() {
        try {
            await navigator.clipboard.writeText(secret)
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
        } catch {
            // Clipboard blocked: the key stays selectable above.
        }
    }
    return (
        <button
            type="button"
            onClick={copy}
            className="inline-flex h-9 items-center rounded-full border border-border px-4 text-sm font-medium text-foreground transition hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
            <span aria-live="polite">{copied ? "Copied" : "Copy key"}</span>
        </button>
    )
}
