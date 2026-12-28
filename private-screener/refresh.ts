import { randomUUID } from "node:crypto"
import {
    alpacaScreenerData, isCompletedScreenerWeek, latestCompletedScreenerSession, prepareScreenerHistory, rankScreenerMovers, recoverScreenerShareCount, refreshAlpacaScreener, screenerCohort, screenerSession,
    screenerRow, type Feed, type History, type ScreenerReference,
} from "../apps/app/lib/market-provider/alpaca-screener"

type Baseline = {
    session_date: string
    feed: string
    symbols: string[]
    payload: [string, History][]
}


export type WorkerConfig = { key: string; secret: string; feed: Feed; origin: string; databaseKey: string }

export function screenerDatabase({ origin, databaseKey }: WorkerConfig) {
    if (new URL(origin).origin !== "https://kesloqtidckaanjtrzmb.supabase.co") {
        throw new Error("Screener is configured for a different Supabase project")
    }

    return async function database(path: string, body?: unknown, prefer?: string, method = body === undefined ? "GET" : "POST") {
        const url = new URL(`/rest/v1/${path}`, origin)
        const response = await fetch(url, {
            redirect: "error", signal: AbortSignal.timeout(10_000),
            method,
            headers: { apikey: databaseKey, authorization: `Bearer ${databaseKey}`, "content-type": "application/json",
                ...(prefer ? { prefer } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
        if (!response.ok) throw new Error(`Screener database returned HTTP ${response.status}`)
        const bodyText = await response.text()
        return bodyText ? JSON.parse(bodyText) : null
    }
}

type StoredReference = { as_of: string; equity_reference: ScreenerReference[] }

export async function checkPrivateScreener(config: WorkerConfig) {
    const database = screenerDatabase(config)
    const [input] = await database("alpaca_screener_input?select=as_of,equity_reference") as StoredReference[]
    const cohort = screenerCohort((input?.equity_reference ?? []).map(recoverScreenerShareCount))
    const snapshots = await alpacaScreenerData({ ...config, deadline: Date.now() + 15_000 }).snapshots(["AAPL"])
    const price = snapshots.AAPL?.latestTrade?.p
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
        throw new Error("Alpaca did not return a valid AAPL snapshot trade")
    }
    return { count: cohort.length, sourceDate: input.as_of, feed: config.feed,
        secProcessed: cohort.filter(row => row.capInitialized).length,
        withEPS: cohort.filter(row => row.epsTtmUsd !== null).length,
        withPositiveEPS: cohort.filter(row => (row.epsTtmUsd ?? 0) > 0).length,
        withMarketCap: cohort.filter(row => row.sharesOutstanding !== null).length }
}

export async function runPrivateScreener(config: WorkerConfig) {
    const started = Date.now()
    const session = screenerSession(started)
    if (!session) return "closed"
    const { key, secret, feed } = config
    const database = screenerDatabase(config)

    const jobToken = randomUUID()
    if (!await database("rpc/alpaca_screener_claim", { p_token: jobToken })) return "already-running"
    try {
        const [input] = await database("alpaca_screener_input?select=as_of,equity_reference") as
            StoredReference[]
        if (!input || input.as_of > session.day || !Array.isArray(input.equity_reference)) {
            throw new Error("An approved US equity reference is required")
        }
        const references = screenerCohort(input.equity_reference.map(recoverScreenerShareCount))
        const symbols = references.map(row => row.symbol)
        const deadline = Math.min(session.close, started + 4 * 60_000)
        const data = alpacaScreenerData({ key, secret, feed, deadline })
        const [cached] = await database("alpaca_screener_baseline?select=session_date,feed,symbols,payload") as Baseline[]
        let history = { day: session.day, rows: new Map(cached?.payload) }
        if (!cached || cached.feed !== feed || cached.session_date !== session.day
            || cached.symbols.length !== symbols.length || symbols.some((symbol, i) => symbol !== cached.symbols[i])) {
            history = await prepareScreenerHistory(symbols, session, data)
            if (Date.now() >= session.close) return "closed"
            await database("alpaca_screener_baseline?on_conflict=singleton", {
                singleton: true, session_date: session.day, feed, symbols, payload: [...history.rows],
            }, "resolution=merge-duplicates,return=minimal")
        }

        return await refreshAlpacaScreener({
            references, history, data,
            publish: (p_session_date, p_as_of, p_rows) =>
                database("rpc/alpaca_screener_publish", { p_session_date, p_as_of, p_feed: feed, p_rows }),
        })
    } finally {
        await database(`alpaca_screener_lease?token=eq.${jobToken}`, undefined, undefined, "DELETE")
    }
}

/** Fill an empty store from the last completed exchange session. Manual only. */
export async function seedCompletedScreener(config: WorkerConfig) {
    const started = Date.now()
    const session = latestCompletedScreenerSession(started)
    if (!session) return { status: "no-completed-session" }
    const database = screenerDatabase(config)
    const token = randomUUID()
    if (!await database("rpc/alpaca_screener_claim", { p_token: token })) return { status: "already-running" }
    try {
        const existing = await database("alpaca_screener_snapshot?select=as_of")
        if (existing.length) return { status: "snapshot-already-present" }
        const [input] = await database("alpaca_screener_input?select=as_of,equity_reference") as StoredReference[]
        const cohort = screenerCohort(input.equity_reference.map(recoverScreenerShareCount))
        const data = alpacaScreenerData({ ...config, deadline: started + 245_000 })
        const history = await prepareScreenerHistory(cohort.map(row => row.symbol), session, data, true)
        const rows = cohort.map(row => screenerRow(row, undefined, history.rows.get(row.symbol), session, started, true))
        const priced = rows.filter(row => row.price_usd !== null).length
        const result = await database("rpc/alpaca_screener_publish", {
            p_session_date: session.day, p_as_of: new Date(session.close).toISOString(), p_feed: config.feed, p_rows: rows,
        })
        return { status: result ? "published" : "superseded", day: session.day, rows: rows.length, priced }
    } finally {
        await database(`alpaca_screener_lease?token=eq.${token}`, undefined, undefined, "DELETE")
    }
}

/** Publish the last completed consolidated session and, on weekends, its weekly movers. */
export async function publishCompletedScreener(config: WorkerConfig) {
    const started = Date.now()
    const session = latestCompletedScreenerSession(started)
    if (!session || started < session.close + 15 * 60_000) return "no-completed-session"
    const database = screenerDatabase(config)
    const existing = await database("alpaca_screener_completed?select=kind,session_date") as
        { kind: string; session_date: string }[]
    const needsDaily = !existing.some(row => row.kind === "daily" && row.session_date >= session.day)
    const needsWeek = isCompletedScreenerWeek(session.day, started)
        && !existing.some(row => row.kind === "weekly" && row.session_date >= session.day)
    if (!needsDaily && !needsWeek) return "up-to-date"
    const [input] = await database("alpaca_screener_input?select=as_of,equity_reference") as StoredReference[]
    if (!input || input.as_of > session.day) throw new Error("An approved US equity reference is required")
    const cohort = screenerCohort(input.equity_reference.map(recoverScreenerShareCount))
    const data = alpacaScreenerData({ ...config, feed: "sip", deadline: started + 245_000 })
    const history = await prepareScreenerHistory(cohort.map(row => row.symbol), session, data, true)
    const rows = cohort.map(reference => {
        const row = screenerRow(reference, undefined, history.rows.get(reference.symbol), session, started, true)
        const cap = row.market_cap_usd
        return { ...row, market_cap_category: cap === null ? null : cap < 2e9 ? "small" : cap < 10e9 ? "mid" : "large" }
    })
    const snapshots = []
    const metadata = { session_date: session.day, as_of: new Date(session.close).toISOString() }
    if (needsDaily && rows.some(row => row.price_usd !== null)) {
        snapshots.push({ ...metadata, kind: "daily", payload: rows })
    }
    if (needsWeek) {
        const weekly = rows.flatMap(row => {
            const week = history.rows.get(row.symbol)?.week
            return week ? [{ symbol: row.symbol, price_usd: week.price, volume: week.volume, session_change_pct: week.changePct }] : []
        })
        const { mostActive, gainers, losers } = rankScreenerMovers(weekly)
        if ([mostActive, gainers, losers].every(group => group.length === 3)) {
            const shortlist = [...mostActive, ...gainers, ...losers]
            snapshots.push({ ...metadata, kind: "weekly", payload: [...new Map(shortlist.map(row => [row.symbol, row])).values()] })
        }
    }
    if (!snapshots.length) throw new Error("Completed SIP bars did not produce a publishable snapshot")
    await database("rpc/alpaca_screener_publish_completed", { snapshots })
    return { status: "published", day: session.day, kinds: snapshots.map(row => row.kind) }
}
