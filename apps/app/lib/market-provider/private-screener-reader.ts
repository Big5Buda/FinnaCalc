import { createClient } from "@supabase/supabase-js"
import { defaultAlpacaDeps, failure, json } from "../alpaca/deps"
import { symbolProfile } from "../investing/catalog"
import { screenerSession } from "./alpaca-screener"

type Row = {
    symbol: string
    market_cap_category: string | null
    price_usd: number | null
    volume: number | null
    session_change_pct: number | null
    change_pct_1m: number | null
    change_pct_6m: number | null
    relative_volume_1m: number | null
    relative_volume_6m: number | null
    eps_ttm_usd: number | null
    pe_ttm: number | null
}

const unavailable = () => failure(503, "market_data_unavailable", "Market data is unavailable right now.")
const name = (row: Row) => symbolProfile(row.symbol)?.name ?? row.symbol
const compareTicker = (a: Row, b: Row) => a.symbol.localeCompare(b.symbol)

function selection(query: URLSearchParams) {
    const caps = (query.get("cap") ?? "").split(",").filter(Boolean)
    if (caps.some(cap => !["large", "mid", "small"].includes(cap))) throw new Error("Invalid market-cap category")
    const changeField = query.get("changePeriod") === "6m" ? "change_pct_6m" : "change_pct_1m"
    const volumeField = query.get("relativeVolumePeriod") === "6m" ? "relative_volume_6m" : "relative_volume_1m"
    const filters = [
        ["price", "price_usd"], ["change", changeField], ["volume", "volume"],
        ["relVolume", volumeField], ["eps", "eps_ttm_usd"], ["pe", "pe_ttm"],
    ] as const
    const readBound = (parameter: string) => {
        const raw = query.get(parameter)
        if (raw === null) return null
        const value = raw.trim() === "" ? NaN : Number(raw)
        if (!Number.isFinite(value)) throw new Error("Enter a valid filter value")
        return value
    }
    const limits = filters.map(([parameter, field]) => ({
        field, min: readBound(parameter + "MoreThan"), max: readBound(parameter + "LowerThan"),
    }))
    const requestedSort = query.get("sort")
    const sort = requestedSort === "changePct" ? changeField
        : filters.find(([field]) => field === requestedSort)?.[1] ?? "volume"
    return { caps, limits, sort, changeField, volumeField, ascending: query.get("dir") === "asc",
        bySymbol: query.get("sort") === "symbol",
        active: caps.length > 0 || limits.some(limit => limit.min !== null || limit.max !== null) }
}

export function screenPrivateRows(rows: Row[], query: URLSearchParams) {
    const { caps, limits, sort, changeField, volumeField, ascending, bySymbol, active } = selection(query)
    if (!active) return []
    return rows.filter(row => {
        if (caps.length && !caps.includes(row.market_cap_category ?? "")) return false
        return limits.every(({ field, min, max }) => {
            if (min === null && max === null) return true
            const value = row[field]
            return value !== null && (min === null || value >= min) && (max === null || value <= max)
        })
    }).sort((a, b) => {
        if (bySymbol) return compareTicker(a, b) * (ascending ? 1 : -1)
        const left = a[sort], right = b[sort]
        if (left === null) return right === null ? compareTicker(a, b) : 1
        if (right === null) return -1
        return (ascending ? left - right : right - left) || compareTicker(a, b)
    }).map(row => ({
        symbol: row.symbol, company: name(row), exchange: "", price: row.price_usd,
        changePct: row[changeField], volume: row.volume, relVolume: row[volumeField],
        eps: row.eps_ttm_usd, pe: row.pe_ttm, cap: row.market_cap_category,
    }))
}

export function privateMarketMovers(rows: Row[]) {
    const row = (entry: Row) => ({ symbol: entry.symbol, name: name(entry), price: entry.price_usd,
        volume: entry.volume, changePct: entry.session_change_pct })
    const priced = rows.filter(entry => entry.price_usd !== null)
    const mostActive = priced.filter(entry => (entry.volume ?? 0) > 0)
        .sort((a, b) => b.volume! - a.volume! || compareTicker(a, b)).slice(0, 3).map(row)
    const gainers = priced.filter(entry => (entry.session_change_pct ?? 0) > 0)
        .sort((a, b) => b.session_change_pct! - a.session_change_pct! || compareTicker(a, b)).slice(0, 3).map(row)
    const losers = priced.filter(entry => (entry.session_change_pct ?? 0) < 0)
        .sort((a, b) => a.session_change_pct! - b.session_change_pct! || compareTicker(a, b)).slice(0, 3).map(row)
    return { mostActive, movers: mostActive, gainers, losers }
}

export async function readPrivateScreener(req: Request, movers: boolean) {
    // Reuse the backend's verified Debug-owner gate without accessing trades
    // or credentials in the separate owner Paper database.
    const owner = defaultAlpacaDeps(req)
    if (!owner.config) return unavailable()
    if (!await owner.verifyUser(req)) return failure(401, "not_authenticated", "Sign in as the owner.")
    const endpoint = process.env.NEXT_PUBLIC_SUPABASE_URL
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!endpoint || !secret || new URL(endpoint).origin !== "https://kesloqtidckaanjtrzmb.supabase.co") return unavailable()

    const query = new URL(req.url).searchParams
    try { if (!movers) selection(query) }
    catch { return failure(400, "invalid_screener_filter", "Enter a valid filter value.") }
    const db = createClient(endpoint, secret, { auth: { autoRefreshToken: false, persistSession: false } })
    const snapshot = () => db.from("alpaca_screener_snapshot").select("session_date,as_of,feed").single()
    for (let attempt = 0; attempt < 2; attempt++) {
        const first = await snapshot()
        if (first.error || !first.data) return unavailable()
        const table = () => db.from("alpaca_screener_stock").select(
            "symbol,market_cap_category,price_usd,volume,session_change_pct,change_pct_1m,change_pct_6m,relative_volume_1m,relative_volume_6m,eps_ttm_usd,pe_ttm",
        ).order("symbol")
        const [page1, page2] = await Promise.all([table().range(0, 999), table().range(1000, 1999)])
        if (page1.error || page2.error) return unavailable()
        const last = await snapshot()
        if (last.error || !last.data) return unavailable()
        if (first.data.as_of !== last.data.as_of) continue
        const rows: Row[] = [...page1.data, ...page2.data]
        if (rows.length !== 2000) return unavailable()
        if (!movers) return json({ rows: screenPrivateRows(rows, query), universeSize: rows.length,
            asOf: first.data.as_of, universeLabel: "IWB and IWM holdings" })
        return json({ ...privateMarketMovers(rows), sessionDate: first.data.session_date, asOf: first.data.as_of,
            delayMinutes: first.data.feed === "delayed_sip" ? 15 : 0,
            session: screenerSession(Date.now())?.day === first.data.session_date ? "intraday" : "closed",
            scope: { provider: `alpaca-${first.data.feed}`, volumeBasis: "alpaca-trading-day-feed",
                symbols: rows.map(row => row.symbol) } })
    }
    return unavailable()
}
