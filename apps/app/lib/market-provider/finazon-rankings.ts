import { symbolProfile } from "../investing/catalog"
import { historyQuota, marketQuota, MarketUnavailable } from "./acquisition"
import type { MarketBar } from "./contracts"
import {
    easternInstant, equityCalendarCovers, equityClock, equityCloseMinute, isRegularBar, previousEquitySession,
} from "./equity-sessions"
import type { FinazonMarket, HistoryReading } from "./finazon"

/**
 * Most active, movers, gainers and losers for GET /api/market-rankings, ranked among a
 * FIXED set of six liquid U.S. stocks from the existing paid Finazon feed. It is
 * not a full-market leaderboard and never claims to be one: the response carries
 * `scope` naming the provider, the six symbols and the volume basis.
 *
 * Evidence is the canonical split-adjusted 5-minute chart series Stock Detail's
 * 1D view already acquires and caches (same acquisition key, same shared quota).
 * Finazon `t` is the bar's opening instant in Unix seconds (normalised by
 * finazonBars); only complete bars inside the NYSE regular session count, per
 * equity-sessions (holidays, early closes).
 *
 * All six are compared at ONE common cutoff on ONE session date, never mixed:
 * - price: the close of the bar ending at the cutoff, emitted on every row as
 *   `price` (never a provider spot quote, so it always matches `changePct`);
 * - previous close: the closing bar of the prior valid session, from the same
 *   series (one response, one split basis). Both closes must be finite and
 *   positive or the session cannot rank;
 * - volume: the provider-reported share volume of every split-adjusted
 *   5-minute bar from the 09:30 open through the cutoff. Every opening
 *   timestamp must be present with a finite, non-negative volume; a measured
 *   zero interval counts as zero, and only a positive total can rank most
 *   active. That is the feed's regular-session volume, not consolidated
 *   whole-market volume, and a later split rescales it like the prices.
 * A partial current session must be at most 15 minutes old. When the current
 * session cannot rank yet, the latest verified completed session answers,
 * labelled closed with its date. Nothing rankable: 429 while lagging symbols can
 * still recover through new acquisitions, otherwise 503.
 */

export const RANKED_SYMBOLS = ["AAPL", "AMZN", "GOOGL", "JPM", "MSFT", "NVDA"] as const
/** `consolidated-daily` is the overnight daily scope (overnight-rankings.ts); this module emits `regular-session-feed`. */
export type RankingScope = { provider: "finazon-basic"; symbols: string[]; volumeBasis: "regular-session-feed" | "consolidated-daily" }
export const rankingScope = (): RankingScope =>
    ({ provider: "finazon-basic", symbols: [...RANKED_SYMBOLS], volumeBasis: "regular-session-feed" as const })

/**
 * `price` is the close at the shared cutoff `asOf`, the same value `changePct`
 * is computed from. Added after the first release: clients decode it as optional.
 */
export type RankingRow = { symbol: string; name: string | null; volume: number | null; changePct: number | null; price: number }
export type MarketRankings = {
    sessionDate: string
    asOf: string
    /** Finazon promises no fixed vendor delay; `asOf` is the actual shared cutoff. */
    delayMinutes: number
    session: "intraday" | "closed"
    mostActive: RankingRow[]
    /** Largest absolute nonzero change first, either sign. Added after the first release: optional for clients. */
    movers: RankingRow[]
    gainers: RankingRow[]
    losers: RankingRow[]
    scope: RankingScope
}
export type RankingMarket = Pick<FinazonMarket, "cachedHistory" | "history">
export type RankingCandidate = { day: string; prior: string; close: number; live: boolean }
type Measured = { symbol: string; volume: number; changePct: number; price: number }
type Verdict = { sessionDate: string; session: MarketRankings["session"]; asOf: number; rows: Measured[] }
type Env = Readonly<Record<string, string | undefined>>

const OPEN = 570
const BAR = 5
const STALE_MS = 15 * 60_000 // product limit on a partial session's cutoff age
const VENDOR_GRACE_MS = 2 * 60_000 // a bar can publish shortly after it completes
const LIST_SIZE = 3
const HISTORY_DAYS = 7 // keeps cachedHistory/history on the canonical 1D chart key
const HISTORY_ROWS = 1000
const DAY_MS = 86_400_000

const ascii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const positive = (value: number) => Number.isFinite(value) && value > 0

/** Complete regular-session 5-minute bars of `day`, keyed by opening minute (ET). */
function sessionBars(series: readonly MarketBar[], day: string, now: number): Map<number, MarketBar> {
    const bars = new Map<number, MarketBar>()
    for (const bar of series) {
        const time = Date.parse(bar.t)
        if (time % 60_000 !== 0 || !isRegularBar(time, BAR, now)) continue
        const local = equityClock(time)
        if (local.day !== day || (local.minute - OPEN) % BAR !== 0) continue
        bars.set(local.minute, bar)
    }
    return bars
}

function lastEnd(bars: Map<number, MarketBar>): number | null {
    let end: number | null = null
    for (const minute of bars.keys()) end = Math.max(end ?? 0, minute + BAR)
    return end
}

function closingBar(series: readonly MarketBar[], day: string, now: number): MarketBar | undefined {
    const close = equityCloseMinute(day)
    return close === null ? undefined : sessionBars(series, day, now).get(close - BAR)
}

/**
 * Sessions worth trying, best first: the current one once its first bar can
 * have completed, then the latest completed one. Never anything older.
 */
export function rankingCandidates(now: number): RankingCandidate[] {
    const today = equityClock(now)
    if (!equityCalendarCovers(today.day)) throw new MarketUnavailable("unsupported")
    const candidate = (day: string | null, live: boolean): RankingCandidate => {
        const prior = day ? previousEquitySession(day) : null
        const close = day ? equityCloseMinute(day) : null
        if (!day || !prior || close === null || !equityCalendarCovers(day) || !equityCalendarCovers(prior))
            throw new MarketUnavailable("unsupported")
        return { day, prior, close, live }
    }
    const close = equityCloseMinute(today.day)
    const completed = candidate(previousEquitySession(today.day), false)
    return close !== null && today.minute >= OPEN + BAR ? [candidate(today.day, true), completed] : [completed]
}

/**
 * One session's comparable evidence for every symbol at one shared cutoff, or
 * null when any symbol lacks it. Completed-session candidates need the closing
 * bar; a live candidate may stop earlier, but not more than 15 minutes ago.
 */
export function evaluateSession(symbols: readonly string[], series: readonly (readonly MarketBar[])[],
    candidate: RankingCandidate, now: number): Verdict | null {
    const sessions = series.map(bars => sessionBars(bars, candidate.day, now))
    const ends = sessions.map(lastEnd)
    if (!sessions.length || ends.some(end => end === null)) return null
    const cutoff = Math.min(...(ends as number[]))
    if (cutoff > candidate.close || (!candidate.live && cutoff !== candidate.close)) return null
    const asOf = easternInstant(candidate.day, cutoff)
    if (asOf === null || asOf > now || (cutoff < candidate.close && now - asOf > STALE_MS)) return null
    const rows: Measured[] = []
    for (const [index, bars] of sessions.entries()) {
        let volume = 0
        let last: MarketBar | undefined
        for (let minute = OPEN; minute < cutoff; minute += BAR) {
            const bar = bars.get(minute)
            if (!bar || !Number.isFinite(bar.v) || bar.v < 0) return null
            volume += bar.v
            last = bar
        }
        const previous = closingBar(series[index], candidate.prior, now)
        if (!last || !previous || !positive(last.c) || !positive(previous.c)) return null
        const changePct = (last.c / previous.c - 1) * 100
        if (!Number.isFinite(volume) || !Number.isFinite(changePct)) return null
        rows.push({ symbol: symbols[index], volume, changePct, price: last.c })
    }
    return { sessionDate: candidate.day, session: cutoff === candidate.close ? "closed" : "intraday", asOf, rows }
}

export function rankRows<T extends { symbol: string; volume: number; changePct: number }>(rows: T[]) {
    return {
        mostActive: rows.filter(row => row.volume > 0)
            .sort((a, b) => b.volume - a.volume || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE),
        movers: rows.filter(row => row.changePct !== 0)
            .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct) || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE),
        gainers: rows.filter(row => row.changePct > 0)
            .sort((a, b) => b.changePct - a.changePct || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE),
        losers: rows.filter(row => row.changePct < 0)
            .sort((a, b) => a.changePct - b.changePct || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE),
    }
}

function present(verdict: Verdict): MarketRankings {
    const ranked = rankRows(verdict.rows)
    const named = (rows: Measured[]): RankingRow[] => rows.map(row =>
        ({ symbol: row.symbol, name: symbolProfile(row.symbol)?.name ?? null, volume: row.volume, changePct: row.changePct, price: row.price }))
    return {
        sessionDate: verdict.sessionDate,
        asOf: new Date(verdict.asOf).toISOString(),
        delayMinutes: 0,
        session: verdict.session,
        mostActive: named(ranked.mostActive),
        movers: named(ranked.movers),
        gainers: named(ranked.gainers),
        losers: named(ranked.losers),
        scope: rankingScope(),
    }
}

/** The bar end a symbol should already reach for the preferred session, and when it exists. */
function goalFor(candidate: RankingCandidate, now: number): { end: number; at: number } {
    const end = candidate.live
        ? Math.min(candidate.close, Math.floor(equityClock(now).minute / BAR) * BAR)
        : candidate.close
    const at = easternInstant(candidate.day, end)
    if (at === null) throw new MarketUnavailable("unsupported")
    return { end, at }
}

function behind(reading: HistoryReading | null, candidate: RankingCandidate, goal: { end: number }, now: number) {
    if (!reading) return true
    const end = lastEnd(sessionBars(reading.series, candidate.day, now))
    return end === null || end < goal.end || !closingBar(reading.series, candidate.prior, now)
}

/** Lag a new acquisition could fix: no reading, or one fetched before the goal bar could exist. */
function recoverable(reading: HistoryReading | null, goal: { at: number }) {
    return !reading || reading.fetchedAt * 1000 < goal.at + VENDOR_GRACE_MS
}

export async function finazonMarketRankings(market: RankingMarket, now = Date.now(), env: Env = process.env): Promise<MarketRankings> {
    const candidates = rankingCandidates(now)
    const symbols = [...RANKED_SYMBOLS]
    const start = new Date(now - HISTORY_DAYS * DAY_MS)
    const nowSeconds = now / 1000
    const readings = await market.cachedHistory(symbols, "5Min", start, HISTORY_ROWS, "split")
    const goal = goalFor(candidates[0], now)
    const lagging = () => symbols.map((_, index) => index)
        .filter(index => behind(readings[index], candidates[0], goal, now) && recoverable(readings[index], goal))

    // Bounded supporting refresh on the shared quota: cold symbols first, then
    // expired ones, rotated per minute so a capped budget reaches all six.
    const refreshable = lagging().filter(index => !readings[index] || readings[index]!.expiresAt <= nowSeconds)
    const { rpm, total } = marketQuota("time_series", env)
    const budget = Math.min(historyQuota("supporting", rpm), total, symbols.length)
    const bucket = Math.floor(now / 60_000)
    const chosen = [refreshable.filter(index => !readings[index]), refreshable.filter(index => readings[index])]
        .flatMap(group => {
            if (!group.length) return []
            const offset = bucket * budget % group.length
            return [...group.slice(offset), ...group.slice(0, offset)]
        }).slice(0, budget)
    const nextMinute = (bucket + 1) * 60
    const retryAt = new Map<number, number>()
    const failed = new Set<number>()
    await Promise.all(chosen.map(async index => {
        try {
            const updated = await market.history(symbols[index], "5Min", start, HISTORY_ROWS, "split", "supporting")
            if (!readings[index] || updated.fetchedAt >= readings[index]!.fetchedAt) readings[index] = updated
            if (updated.retryAt) retryAt.set(index, updated.retryAt)
        } catch (error) {
            if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
            if (error.reason !== "capacity") failed.add(index)
            else retryAt.set(index, error.retryAt ?? (error.cooldown > 0 ? nowSeconds + error.cooldown : nextMinute))
        }
    }))

    const series = readings.map(reading => reading?.series ?? [])
    for (const candidate of candidates) {
        const verdict = evaluateSession(symbols, series, candidate, now)
        if (verdict) return present(verdict)
    }
    // Warming only while some lagging symbol can still catch up; otherwise the
    // data genuinely is not there and a retry would be futile. A zero budget
    // cannot warm anything until configuration changes.
    if (budget === 0) throw new MarketUnavailable("upstream")
    const waits = lagging().filter(index => !failed.has(index)).map(index => {
        const known = retryAt.get(index)
        if (known && known > nowSeconds) return known
        const reading = readings[index]
        return reading && reading.expiresAt > nowSeconds ? reading.expiresAt : nextMinute
    })
    if (!waits.length) throw new MarketUnavailable("upstream")
    throw new MarketUnavailable("capacity", Math.max(1, Math.min(900, Math.ceil(Math.min(...waits) - nowSeconds))))
}

let inflight: Promise<MarketRankings> | null = null

/**
 * Concurrent requests on one instance share a single evaluation; across
 * instances the acquisition layer's durable cache and quota coalesce the
 * vendor calls. A failure is never kept: the next request evaluates again.
 */
export function sharedMarketRankings(market: RankingMarket, now = Date.now(), env: Env = process.env): Promise<MarketRankings> {
    if (inflight) return inflight
    const task = finazonMarketRankings(market, now, env).finally(() => { if (inflight === task) inflight = null })
    inflight = task
    return task
}
