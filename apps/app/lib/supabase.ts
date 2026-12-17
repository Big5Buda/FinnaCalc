import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { sessionAssurance, sessionIdentity } from "@/lib/mfa-claims"
import { admittedIdentity } from "@/lib/auth-admission"

/**
 * Browser-side Supabase client (singleton).
 *
 * Required environment variables:
 *   NEXT_PUBLIC_SUPABASE_URL       – your project URL (Settings → API)
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY  – the public anon key (Settings → API)
 *
 * The anon key is safe to expose to the browser; row-level security on the
 * Supabase side is what protects your data. The session is persisted in
 * localStorage and refreshed automatically.
 */

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey)

let client: SupabaseClient | null = null

export function getSupabase(): SupabaseClient {
    if (!isSupabaseConfigured) {
        throw new Error(
            "Supabase is not configured. Add NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY to your environment variables."
        )
    }
    if (!client) {
        client = createClient(supabaseUrl as string, supabaseAnonKey as string, {
            auth: {
                persistSession: true,
                autoRefreshToken: true,
                detectSessionInUrl: true,
            },
        })
    }
    return client
}

/**
 * Authorization header for API routes that verify the signed-in user
 * (brokerage routes, among others). Empty when signed out or unconfigured — the
 * route then responds 401 and the UI shows its sign-in prompt.
 *
 * Also empty for a provisional session that has not finished the
 * authenticator-app step, and for an expired token the SDK could not refresh:
 * the browser never offers the server a token it would not itself treat as
 * signed in. The token must also belong to the session AuthProvider admitted
 * (lib/auth-admission.ts), so a session the SDK saved during sign-out, or one
 * for an account the UI has not switched to, is never attached. The server enforces the same rule independently once
 * FINNACALC_REQUIRE_TOTP_MFA is on (lib/supabase-auth.ts).
 */
export async function supabaseAuthHeader(): Promise<Record<string, string>> {
    if (!isSupabaseConfigured) return {}
    try {
        const { data } = await getSupabase().auth.getSession()
        const session = data.session
        if (!session || sessionAssurance(session) !== "verified") return {}
        const identity = sessionIdentity(session)
        if (!identity || identity !== admittedIdentity()) return {}
        return { Authorization: `Bearer ${session.access_token}` }
    } catch {
        return {}
    }
}
