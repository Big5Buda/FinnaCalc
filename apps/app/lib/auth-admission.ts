/**
 * Which session the browser has admitted, shared by AuthProvider (which
 * decides) and lib/supabase.ts (which attaches tokens to API calls).
 *
 * A valid aal2 TOTP token in Supabase's storage is necessary but not enough
 * to be signed in. The SDK saves a session, and announces it, before the call
 * that produced it resolves, so a verification or sign-in that finishes while
 * the user is signing out would otherwise re-admit the session they were
 * leaving. Sign-out therefore raises a synchronous block first: while it is
 * up nothing is admitted, whatever the SDK reports. It comes down only when
 * the SDK confirms the local session is gone, or when the user explicitly
 * starts a new sign-in. A failed sign-out keeps it up, because the SDK cannot
 * promise its storage was cleared.
 *
 * Module state, not React state, so the API client can read it without a
 * render and so it resets with the page.
 */

let admitted = ""
let blocked = false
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
    admitted = ""
    return ++generation
}

/** Lifts the block only if the SDK cleared the session and nothing newer started. */
export function finishSignOut(token: number, cleared: boolean): void {
    if (cleared && token === generation) blocked = false
}

/** The user explicitly began a new first factor: a fresh start is allowed. */
export function beginFirstFactor(): number {
    blocked = false
    admitted = ""
    return ++generation
}

/** True while a first-factor attempt started at `token` is still the latest auth action. */
export function isCurrentAttempt(token: number): boolean {
    return token === generation && !blocked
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
    generation = 0
}
