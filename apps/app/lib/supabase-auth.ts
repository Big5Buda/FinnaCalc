import { createClient } from "@supabase/supabase-js"

/**
 * Server-side verification of the app's Supabase access token.
 *
 * Verification uses the public anon key (validating a JWT needs no
 * service-role privileges).
 */
export async function verifiedAppUserId(req: Request): Promise<string | null> {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    if (!url || !anonKey) return null

    const authHeader = req.headers.get("authorization") ?? ""
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    if (!token) return null

    try {
        const supabase = createClient(url, anonKey, {
            auth: { autoRefreshToken: false, persistSession: false },
        })
        const { data, error } = await supabase.auth.getUser(token)
        if (error || !data?.user?.id) return null
        return data.user.id
    } catch {
        return null
    }
}
