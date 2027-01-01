import { createClient } from "@supabase/supabase-js"
import { defaultAlpacaDeps, failure, json } from "../alpaca/deps"
import { symbolProfile } from "../investing/catalog"
import { latestCompletedScreenerSession, rankScreenerMovers, screenerSession, type MoverRow } from "./alpaca-screener"
import { easternInstant, equityClock } from "./equity-sessions"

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
const name = (row: { symbol: string }) => symbolProfile(row.symbol)?.name ?? row.symbol
const compareTicker = (a: Row, b: Row) => a.symbol.localeCompare(b.symbol)

function selection(query: URLSearchParams, publicView = false) {
    const caps = (query.get("cap") ?? "").split(",").filter(Boolean)
    if (caps.some(cap => !["large", "mid", "small"].includes(cap))) throw new Error("Invalid market-cap category")
    const period = query.get("changePeriod")
    const changeField = period === "6m" ? "change_pct_6m"
        : (period === "1d" || (publicView && period === null) ? "session_change_pct" : "change_pct_1m")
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
    const preset = publicView ? query.get("preset") : null
    const byMove = preset === "gainers" || preset === "losers"
    const requestedSort = query.get("sort") ?? (byMove ? "changePct" : null)
    const sort: typeof filters[number][1] = requestedSort === "changePct" ? changeField
        : filters.find(([field]) => field === requestedSort)?.[1] ?? "volume"
    const ascending = (query.get("dir") ?? (preset === "losers" ? "asc" : "desc")) === "asc"
    return { caps, limits, sort, changeField, volumeField, ascending, preset,
        bySymbol: query.get("sort") === "symbol",
        active: caps.length > 0 || limits.some(limit => limit.min !== null || limit.max !== null) } as const
}

export function screenPrivateRows(rows: Row[], query: URLSearchParams, publicView = false) {
    const { caps, limits, sort, changeField, volumeField, ascending, bySymbol, active, preset } = selection(query, publicView)
    if (!active && (!publicView || query.get("snapshot") === "completed")) return []
    return rows.filter(row => {
        if (preset === "actives" && !(row.volume !== null && row.volume > 0)) return false
        if (preset === "gainers" && !(row[changeField] !== null && row[changeField] > 0)) return false
        if (preset === "losers" && !(row[changeField] !== null && row[changeField] < 0)) return false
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

export function privateMarketMovers(rows: MoverRow[]) {
    const row = (entry: MoverRow) => ({ symbol: entry.symbol, name: name(entry), price: entry.price_usd,
        volume: entry.volume, changePct: entry.session_change_pct })
    const ranked = rankScreenerMovers(rows)
    const mostActive = ranked.mostActive.map(row)
    return { mostActive, movers: mostActive, gainers: ranked.gainers.map(row), losers: ranked.losers.map(row) }
}

export function isCurrentMoverSnapshot(snapshot: { session_date: string; as_of: string }, now: number) {
    const session = screenerSession(now)
    // Allow the normal 15-minute cadence, schedule jitter and worker runtime.
    const grace = 40 * 60_000
    const asOf = Date.parse(snapshot.as_of)
    if (!Number.isFinite(asOf) || asOf > now) return false
    if (session && (now - session.open >= grace || snapshot.session_date === session.day)) {
        return snapshot.session_date === session.day && now - asOf < grace
    }
    const completed = latestCompletedScreenerSession(now)
    return completed !== null && snapshot.session_date === completed.day
        && asOf >= completed.close - grace && asOf <= completed.close
}

function isCurrentCompletedSnapshot(day: string, now: number) {
    // The overnight snapshot can remain current until the 2 a.m. Central run
    // and its retry window finish (4 a.m. Eastern).
    const eastern = equityClock(now).day
    const cutoff = easternInstant(eastern, 4 * 60)
    if (cutoff === null) return false
    if (now >= cutoff) return day === latestCompletedScreenerSession(cutoff)?.day
    const yesterday = equityClock(cutoff - 12 * 60 * 60_000).day
    const priorCutoff = easternInstant(yesterday, 4 * 60)
    return day === latestCompletedScreenerSession(now)?.day
        || (priorCutoff !== null && day === latestCompletedScreenerSession(priorCutoff)?.day)
}

export async function readPrivateScreener(req: Request, movers: boolean) {
    // Reuse the backend's verified Debug-owner gate without accessing trades
    // or credentials in the separate owner Paper database.
    const owner = defaultAlpacaDeps(req)
    if (!owner.config) return unavailable()
    if (!await owner.verifyUser(req)) return failure(401, "not_authenticated", "Sign in as the owner.")
    return readScreenerSnapshot(new URL(req.url).searchParams, movers, false)
}

/** Only the three published rankings are available in this mode. */
export function readPublicMarketMovers(req: Request) {
    if (new URL(req.url).hostname !== "alpaca-paper-test.finnacalc.com"
        || process.env.VERCEL_ENV !== "preview"
        || process.env.VERCEL_GIT_COMMIT_REF !== "codex/alpaca-paper-testing") return unavailable()
    return readScreenerSnapshot(new URLSearchParams(), true, true)
}

function screenerDatabase() {
    const endpoint = process.env.NEXT_PUBLIC_SUPABASE_URL
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!endpoint || !secret || new URL(endpoint).origin !== "https://kesloqtidckaanjtrzmb.supabase.co") return null
    return createClient(endpoint, secret, { auth: { autoRefreshToken: false, persistSession: false } })
}

const completedSnapshot = (db: NonNullable<ReturnType<typeof screenerDatabase>>, kind: "daily" | "weekly") =>
    db.from("alpaca_screener_completed").select("session_date,as_of,payload").eq("kind", kind).maybeSingle()

/** Publish only the nine ranked rows once the saved snapshot reaches the close. */
export async function publicCompletedScreenMovers(now = Date.now()) {
    if (screenerSession(now)) return null
    const session = latestCompletedScreenerSession(now)
    const db = screenerDatabase()
    if (!session || !db) return null
    const { data, error } = await completedSnapshot(db, "daily")
    if (error || !data || data.session_date !== session.day || Date.parse(data.as_of) !== session.close
        || !Array.isArray(data.payload) || data.payload.length !== 2000) return null
    const { mostActive, gainers, losers } = privateMarketMovers(data.payload)
    if (![mostActive, gainers, losers].every(rows => rows.length === 3)) return null
    return { sessionDate: session.day, asOf: data.as_of, session: "closed", delayMinutes: 0,
        scope: { provider: "completed-market-snapshot", volumeBasis: "completed-sip" },
        mostActive, gainers, losers }
}

async function completedScreener(db: NonNullable<ReturnType<typeof screenerDatabase>>, query: URLSearchParams, publicView: boolean) {
    try { selection(query, publicView) }
    catch { return failure(400, "invalid_screener_filter", "Enter a valid filter value.") }
    const { data, error } = await completedSnapshot(db, "daily")
    const now = Date.now()
    if (error || !data || !isCurrentCompletedSnapshot(data.session_date, now)
        || !Array.isArray(data.payload) || data.payload.length !== 2000) return unavailable()
    const rows = screenPrivateRows(data.payload, query, publicView)
    const limit = Number(query.get("limit"))
    const limitRequested = Number.isSafeInteger(limit) && limit > 0
    const cap = publicView && limitRequested ? Math.min(limit, 100)
        : (publicView && query.get("snapshot") !== "completed" ? 60 : rows.length)
    return json({ rows: rows.slice(0, cap), universeSize: data.payload.length, asOf: data.as_of, volumeBasis: "completed-sip",
        ...(publicView ? { universeLabel: "Tracked U.S. stocks · completed trading session" } : {}) })
}

export async function readPublicCompletedScreener(req: Request) {
    const db = screenerDatabase()
    return db ? completedScreener(db, new URL(req.url).searchParams, true) : unavailable()
}

async function readScreenerSnapshot(query: URLSearchParams, movers: boolean, publish: boolean) {
    const db = screenerDatabase()
    if (!db) return unavailable()
    if (!movers && query.get("snapshot") === "completed") return completedScreener(db, query, false)

    try { if (!movers) selection(query) }
    catch { return failure(400, "invalid_screener_filter", "Enter a valid filter value.") }
    const now = Date.now()
    const snapshot = () => db.from("alpaca_screener_snapshot").select("session_date,as_of,feed").single()
    let partialMovers: Response | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
        const first = await snapshot()
        if (first.error || !first.data || (movers && !isCurrentMoverSnapshot(first.data, Date.now()))) break
        const table = () => db.from("alpaca_screener_stock").select(
            "symbol,market_cap_category,price_usd,volume,session_change_pct,change_pct_1m,change_pct_6m,relative_volume_1m,relative_volume_6m,eps_ttm_usd,pe_ttm",
        ).order("symbol")
        const [page1, page2] = await Promise.all([table().range(0, 999), table().range(1000, 1999)])
        if (page1.error || page2.error) break
        const last = await snapshot()
        if (last.error || !last.data) break
        if (first.data.as_of !== last.data.as_of) continue
        const rows: Row[] = [...page1.data, ...page2.data]
        if (rows.length !== 2000) break
        if (!movers) return json({ rows: screenPrivateRows(rows, query), universeSize: rows.length,
            asOf: first.data.as_of, universeLabel: "IWB and IWM holdings" })
        const rankings = privateMarketMovers(rows)
        const response = json({ ...publishedRankings(rankings, publish), sessionDate: first.data.session_date, asOf: first.data.as_of,
            delayMinutes: first.data.feed === "delayed_sip" ? 15 : 0,
            session: screenerSession(now)?.day === first.data.session_date ? "intraday" : "closed",
            scope: { provider: `alpaca-${first.data.feed}`, volumeBasis: "alpaca-trading-day-feed",
                ...(publish ? {} : { symbols: rows.map(row => row.symbol) }) } })
        const lengths = [rankings.mostActive.length, rankings.gainers.length, rankings.losers.length]
        if (lengths.every(length => length === 3)) return response
        if (lengths.some(length => length > 0)) partialMovers = response
        break
    }
    if (!movers) return unavailable()

    const { data, error } = await completedSnapshot(db, "weekly")
    const age = now - Date.parse(data?.as_of ?? "")
    // Keep an earlier completed week available during a missed weekend run.
    if (error || !data || !(age >= 0 && age < 14 * 86400_000) || !Array.isArray(data.payload)) {
        return partialMovers ?? unavailable()
    }
    const rankings = privateMarketMovers(data.payload)
    if (![rankings.mostActive, rankings.gainers, rankings.losers].every(group => group.length === 3)) {
        return partialMovers ?? unavailable()
    }
    return json({ ...publishedRankings(rankings, publish), sessionDate: data.session_date, asOf: data.as_of, delayMinutes: 0, session: "closed",
        scope: { provider: "alpaca-sip-weekly", volumeBasis: "completed-sip-week",
            ...(publish ? {} : { symbols: (data.payload as MoverRow[]).map(row => row.symbol) }) } })
}

function publishedRankings(rankings: ReturnType<typeof privateMarketMovers>, publish: boolean) {
    if (!publish) return rankings
    const { mostActive, gainers, losers } = rankings
    return { mostActive, gainers, losers }
}
