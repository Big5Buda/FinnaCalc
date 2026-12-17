/**
 * Which session the browser has admitted, shared by AuthProvider (which
 * decides) and lib/supabase.ts (which attaches tokens to API calls).
 *
 * A valid aal2 TOTP token in Supabase's storage is necessary but not enough
 * to be signed in. The SDK saves a session, and announces it, before the call
 * that produced it resolves, so a verification or sign-in that finishes while
 * the user is signing out would otherwise re-admit the session they were
 * leaving. Sign-out therefore raises a synchronous block first: while it is
 * up nothing is admitted, whatever the SDK reports.
 *
 * Two phases. While the SDK sign-out is still *pending*, a new sign-in is
 * refused outright: the SDK queues auth calls behind one lock, so an older
 * verification could still land before the queued sign-out removes its
 * session, and lifting the block early would let it through. Once the
 * sign-out *settles*, the block comes down if the SDK confirmed its local
 * session is gone. If it could not, the block stays (the SDK cannot promise
 * its storage was cleared) until the user explicitly starts a new sign-in.
 *
 * Module state, not React state, so the API client can read it without a
 * render and so it resets with the page.
 */

let admitted = ""
let blocked = false
let pending = false
let generation = 0

/** Records the identity (user:session) of a verified session, unless blocked. */
export function admitSession(identity: string): boolean {
    if (blocked || !identity) {
        admitted = ""
        return false
    }
    admitted = identity
    return true
}

/** The current session is not (or no longer) admitted. */
export function withdrawAdmission(): void {
    admitted = ""
}

/** Synchronously, before any await: nothing is admitted until this settles. */
export function beginSignOut(): number {
    blocked = true
    pending = true
    admitted = ""
    return ++generation
}

/**
 * The SDK sign-out started at `token` finished. Ends the pending phase, and
 * lifts the block only if the SDK cleared the session. A settlement from an
 * older sign-out changes nothing while a newer one is still running.
 */
export function finishSignOut(token: number, cleared: boolean): void {
    if (token !== generation) return
    pending = false
    if (cleared) blocked = false
}

/**
 * The user explicitly began a new first factor. Refused (null) while a
 * sign-out is still pending; otherwise lifts any failed-sign-out block.
 */
export function beginFirstFactor(): number | null {
    if (pending) return null
    blocked = false
    admitted = ""
    return ++generation
}

export function signOutPending(): boolean {
    return pending
}

/** True while a first-factor attempt started at `token` is still the latest auth action. */
export function isCurrentAttempt(token: number): boolean {
    return token === generation && !blocked && !pending
}

export function admissionBlocked(): boolean {
    return blocked
}

export function admittedIdentity(): string {
    return blocked ? "" : admitted
}

/** Test hook. */
export function resetAdmissionForTests(): void {
    admitted = ""
    blocked = false
    pending = false
    generation = 0
}
