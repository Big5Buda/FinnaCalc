import { NextResponse } from "next/server"
import { MarketUnavailable } from "./acquisition"

export function finazonResponseHeaders(original?: Headers): Headers {
    const headers = new Headers(original)
    headers.set("X-Finna-Market-Source", "finazon-v1")
    headers.set("Cache-Control", "no-store")
    return headers
}

export function marketError(error: unknown, unavailable = "Market data is unavailable."): NextResponse {
    if (error instanceof MarketUnavailable) {
        return NextResponse.json({ error: unavailable }, {
            status: error.reason === "unsupported" ? 503 : error.reason === "capacity" ? 429 : 503,
            headers: { "Cache-Control": "no-store", ...(error.reason === "capacity" ? { "Retry-After": String(error.cooldown || (error.retryAt ? Math.max(1, Math.ceil(error.retryAt - Date.now() / 1000)) : 60)) } : {}) },
        })
    }
    return NextResponse.json({ error: unavailable }, { status: 500, headers: { "Cache-Control": "no-store" } })
}

export function marketSymbolsParameter(raw: string | null, limit: number): { symbols: string[]; truncated: string[] } | null {
    if (raw === null || raw.length > 2048) return null
    const values = [...new Set(raw.split(",").map(symbol => symbol.trim().toUpperCase()).filter(Boolean))]
    return { symbols: values.slice(0, limit), truncated: values.slice(limit) }
}
