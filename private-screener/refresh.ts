import { randomUUID } from "node:crypto"
import {
    alpacaScreenerData, prepareScreenerHistory, recoverScreenerShareCount, refreshAlpacaScreener, screenerCohort, screenerSession,
    type Feed, type History, type ScreenerReference,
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
