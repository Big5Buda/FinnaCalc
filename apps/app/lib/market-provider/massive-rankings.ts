import { unstable_cache } from "next/cache"
import { companyNames } from "../investing/names"
import { MarketUnavailable } from "./acquisition"
import { equityCalendarCovers, equityClock, equityCloseMinute, previousEquitySession } from "./equity-sessions"

/**
 * Full-market rankings (most active, gainers, losers) for GET /api/market-rankings,
 * from Massive's licensed US stocks REST API. Server only, off unless
 * MASSIVE_MARKET_RANKINGS_ENABLED is exactly "true" and MASSIVE_API_KEY is set.
 *
 * Provider semantics this relies on (massive.com docs and knowledge base, Dec 2026):
 * - Full Market Snapshot `day` covers the regular session: o/h/l/c never take a
 *   Form T (extended-hours or overnight) price, and `day` reads zero until the
 *   ticker trades after 09:30 ET. `day.v` DOES include pre-market shares once the
 *   open has printed, and the snapshot is reset at 21:00 ET when the overnight
 *   session opens. `updated` is Unix nanoseconds. `todaysChangePerc` moves with
 *   extended-hours trades, so it is never read here.
 * - Grouped Daily bars take o/h/l/c only from non-Form-T trades (closing print
 *   included) while `v` includes pre-market and after-hours shares. `adjusted=true`
 *   is split-adjusted; `t` is Unix milliseconds, documented variously as midnight
 *   ET and, from 2026-12-07, 21:00 ET the evening before.
 *
 * Volume is therefore the provider's trading-day volume, extended hours included,
 * never presented as regular-session-only (the route labels it in a header).
 * Prices are regular-session: snapshot day.c or the daily close, ranked against the
 * previous session's split-adjusted daily close fetched now, which shares the
 * current session's share basis.
 */

export type RankingRow = { symbol: string; name: string | null; volume: number | null; changePct: number | null }
export type MarketRankings = {
    sessionDate: string
    asOf: string
    delayMinutes: number
    session: "intraday" | "closed"
    mostActive: RankingRow[]
    gainers: RankingRow[]
    losers: RankingRow[]
}
export type RankingPlan = {
    source: "snapshot" | "grouped"
    session: "intraday" | "closed"
    sessionDate: string
    prior: string
}
export type MassiveConfig = { key: string; delayMinutes: number }
type Env = Readonly<Record<string, string | undefined>>
type Fetch = (input: URL, init: RequestInit) => Promise<Response>
type Bar = { c: number; v: number | null }
type Observation = { symbol: string; volume: number | null; changePct: number | null }

const BASE = "https://api.massive.com"
const LIST_SIZE = 3
/** Massive ticker types ranked here: common stock and ADR common. REITs list as CS. */
export const LISTED_TYPES = ["CS", "ADRC"] as const
const DEFAULT_DELAY = 15
const MAX_DELAY = 30 // keeps the post-close snapshot window inside the 21:00 ET reset
const OPEN = 570
const OPEN_SETTLE = 5 // minutes of delayed tape before the session is ranked at all
const CLOSE_PRINT = 2 // the closing print can carry a timestamp just after the close
const AFTER_HOURS = 240 // daily volume accrues until 20:00 ET (17:00 on early closes)
const FINAL_GRACE = 20 // late corrections before a daily bar is read as final
const STALE_MS = 5 * 60_000
const SKEW_MS = 60_000
const MAX_REFERENCE_PAGES = 40
export const MIN_UNIVERSE = 1000
const SNAPSHOT_PRESENT = 0.9
const SNAPSHOT_PRICED = 0.4
const DAILY_COVERAGE = 0.8
const RANKING_TTL = 45
const REFERENCE_TTL = 6 * 3600

const upstream = () => new MarketUnavailable("upstream")
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
const ascii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function massiveRankingsConfig(env: Env = process.env): MassiveConfig {
    if (env.MASSIVE_MARKET_RANKINGS_ENABLED !== "true") throw new MarketUnavailable("unsupported")
    const key = env.MASSIVE_API_KEY?.trim()
    if (!key) throw new MarketUnavailable("configuration")
    const raw = env.MASSIVE_DELAY_MINUTES?.trim()
    if (!raw) return { key, delayMinutes: DEFAULT_DELAY }
    if (!/^\d{1,2}$/.test(raw) || Number(raw) > MAX_DELAY) throw new MarketUnavailable("configuration")
    return { key, delayMinutes: Number(raw) }
}

function shiftDay(day: string, days: number): string {
    const date = new Date(day + "T12:00:00Z")
    date.setUTCDate(date.getUTCDate() + days)
    return date.toISOString().slice(0, 10)
}

/** The UTC instant of a wall-clock minute in New York. */
export function easternInstant(day: string, minute: number): number {
    const base = Date.parse(day + "T00:00:00Z") + minute * 60_000
    for (const hours of [4, 5]) {
        const time = base + hours * 3_600_000
        const clock = equityClock(time)
        if (clock.day === day && clock.minute === minute) return time
    }
    throw new MarketUnavailable("unsupported")
}

/**
 * Which session to rank and from which feed, judged on the DELAYED clock: the
 * tape a delayed plan sees is `delayMinutes` behind the wall clock.
 * - snapshot/intraday: the delayed tape is inside today's regular session.
 * - snapshot/closed: the regular session has ended on the delayed tape but the
 *   daily bar is still accruing after-hours volume; day.c is already final.
 * - grouped/closed: the latest session whose daily bar is final.
 */
export function rankingPlan(now: number, delayMinutes: number): RankingPlan {
    const today = equityClock(now)
    const close = equityCloseMinute(today.day)
    const covered = (...days: (string | null)[]) => days.every(day => day !== null && equityCalendarCovers(day))
    if (close !== null) {
        const effective = equityClock(now - delayMinutes * 60_000)
        const prior = previousEquitySession(today.day)
        if (effective.day === today.day && effective.minute >= OPEN + OPEN_SETTLE && covered(today.day, prior)) {
            if (effective.minute < close + CLOSE_PRINT)
                return { source: "snapshot", session: "intraday", sessionDate: today.day, prior: prior! }
            if (today.minute < close + AFTER_HOURS + delayMinutes + FINAL_GRACE)
                return { source: "snapshot", session: "closed", sessionDate: today.day, prior: prior! }
            return { source: "grouped", session: "closed", sessionDate: today.day, prior: prior! }
        }
    }
    const sessionDate = previousEquitySession(today.day)
    const prior = sessionDate ? previousEquitySession(sessionDate) : null
    if (!covered(today.day, sessionDate, prior)) throw new MarketUnavailable("unsupported")
    return { source: "grouped", session: "closed", sessionDate: sessionDate!, prior: prior! }
}

async function massiveJson(path: string, key: string, fetchImpl: Fetch): Promise<Record<string, unknown>> {
    const url = new URL(path, BASE)
    // next_url comes from the response body; the key only ever goes to Massive.
    if (url.origin !== BASE) throw upstream()
    let response: Response
    try {
        response = await fetchImpl(url, {
            headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(20_000),
        })
    } catch {
        throw upstream()
    }
    if (response.status === 429) {
        const wait = Number(response.headers.get("Retry-After"))
        throw new MarketUnavailable("capacity", Number.isInteger(wait) && wait > 0 && wait <= 3600 ? wait : 60)
    }
    if (response.status === 401 || response.status === 403) throw new MarketUnavailable("configuration")
    if (!response.ok) throw upstream()
    let body: unknown
    try {
        body = await response.json()
    } catch {
        throw upstream()
    }
    // Delayed plans answer "DELAYED"; anything else (ERROR, NOT_AUTHORIZED) is not data.
    if (!isRecord(body) || (body.status !== "OK" && body.status !== "DELAYED")) throw upstream()
    return body
}

/**
 * Every listed common stock and ADR active on `day` (point in time, so a Friday
 * leaderboard read on Monday neither gains Monday's listings nor loses Friday's
 * delistings), walked to the last page or not at all.
 */
export async function listedUniverse(day: string, key: string, fetchImpl: Fetch): Promise<Map<string, string | null>> {
    const universe = new Map<string, string | null>()
    for (const type of LISTED_TYPES) {
        let next: string | null = `/v3/reference/tickers?market=stocks&type=${type}&active=true&date=${day}&limit=1000`
        for (let page = 0; next; page++) {
            if (page >= MAX_REFERENCE_PAGES) throw upstream()
            const body = await massiveJson(next, key, fetchImpl)
            if (!Array.isArray(body.results)) throw upstream()
            for (const row of body.results) {
                if (!isRecord(row) || typeof row.ticker !== "string" || !row.ticker) throw upstream()
                // A row the filter should not have returned is excluded, not ranked.
                if (row.type !== type || row.market !== "stocks" || row.active !== true) continue
                universe.set(row.ticker, typeof row.name === "string" && row.name.trim() ? row.name.trim() : null)
            }
            if (body.next_url !== undefined && body.next_url !== null && typeof body.next_url !== "string") throw upstream()
            next = typeof body.next_url === "string" && body.next_url ? body.next_url : null
        }
    }
    if (universe.size < MIN_UNIVERSE) throw upstream()
    return universe
}

/** Bulk endpoints answer in one page: a cursor or a count that disagrees means partial data. */
function bulkRows(body: Record<string, unknown>, field: "tickers" | "results", counter: "count" | "resultsCount"): unknown[] {
    const rows = body[field] ?? (field === "results" ? [] : undefined)
    if (!Array.isArray(rows) || (body.next_url !== undefined && body.next_url !== null)) throw upstream()
    if (body[counter] !== undefined && body[counter] !== rows.length) throw upstream()
    return rows
}

/**
 * One session's daily bars. A row with an unusable price or another day's
 * timestamp is an isolated gap; a short, paged or duplicated payload fails.
 */
export async function groupedDaily(day: string, adjusted: boolean, key: string, fetchImpl: Fetch): Promise<Map<string, Bar>> {
    const body = await massiveJson(`/v2/aggs/grouped/locale/us/market/stocks/${day}?adjusted=${adjusted}&include_otc=false`, key, fetchImpl)
    if (body.adjusted !== adjusted) throw upstream()
    const results = bulkRows(body, "results", "resultsCount")
    const earliest = easternInstant(shiftDay(day, -1), 21 * 60)
    const latest = easternInstant(shiftDay(day, 1), 0)
    const bars = new Map<string, Bar>()
    const seen = new Set<string>()
    for (const row of results) {
        if (!isRecord(row) || typeof row.T !== "string" || !row.T) throw upstream()
        if (seen.has(row.T)) throw upstream()
        seen.add(row.T)
        if (row.otc === true || typeof row.t !== "number" || row.t < earliest || row.t > latest || !positive(row.c)) continue
        bars.set(row.T, { c: row.c, v: positive(row.v) ? row.v : null })
    }
    return bars
}

type Snapshot = { bars: Map<string, Bar & { updated: number }>; present: Set<string> }

/**
 * Regular-session day bars from the full-market snapshot. Price and volume are
 * independent: day.c alone ranks a mover. day.v is only read beside a regular
 * print (day.c > 0), because before the first regular trade the whole day bar
 * is zero and the shares traded so far are not exposed through `day` at all.
 */
export async function marketSnapshot(day: string, now: number, key: string, fetchImpl: Fetch): Promise<Snapshot> {
    const body = await massiveJson("/v2/snapshot/locale/us/markets/stocks/tickers?include_otc=false", key, fetchImpl)
    const rows = bulkRows(body, "tickers", "count")
    const open = easternInstant(day, OPEN)
    const bars = new Map<string, Bar & { updated: number }>()
    const present = new Set<string>()
    for (const row of rows) {
        if (!isRecord(row) || typeof row.ticker !== "string" || !row.ticker) throw upstream()
        if (present.has(row.ticker)) throw upstream()
        present.add(row.ticker)
        const updated = typeof row.updated === "number" ? row.updated / 1e6 : NaN // ns -> ms
        if (!Number.isFinite(updated) || updated < open || updated > now + SKEW_MS) continue
        const bar = row.day
        if (!isRecord(bar) || !positive(bar.c)) continue
        bars.set(row.ticker, { c: bar.c, v: positive(bar.v) ? bar.v : null, updated })
    }
    return { bars, present }
}

function coverage(universe: Map<string, unknown>, held: { has(symbol: string): boolean }, minimum: number) {
    let count = 0
    for (const symbol of universe.keys()) if (held.has(symbol)) count++
    if (count < universe.size * minimum) throw upstream()
}

function changePct(current: Bar | undefined, prior: Bar | undefined): number | null {
    if (!current || !prior) return null
    const value = (current.c / prior.c - 1) * 100
    return Number.isFinite(value) ? value : null
}

export function rankObservations(rows: Observation[]) {
    const active = rows.filter(row => positive(row.volume))
        .sort((a, b) => b.volume! - a.volume! || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE)
    const priced = rows.filter(row => typeof row.changePct === "number" && Number.isFinite(row.changePct))
    const gainers = priced.filter(row => row.changePct! > 0)
        .sort((a, b) => b.changePct! - a.changePct! || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE)
    const losers = priced.filter(row => row.changePct! < 0)
        .sort((a, b) => a.changePct! - b.changePct! || ascii(a.symbol, b.symbol)).slice(0, LIST_SIZE)
    return { mostActive: active, gainers, losers }
}

export async function buildMarketRankings(config: MassiveConfig, plan: RankingPlan, now: number,
    fetchImpl: Fetch, universe: Map<string, string | null>): Promise<MarketRankings> {
    const { key } = config
    const priorBars = await groupedDaily(plan.prior, true, key, fetchImpl)
    coverage(universe, priorBars, DAILY_COVERAGE)
    const observations: Observation[] = []
    let asOf: number
    if (plan.source === "snapshot") {
        const snapshot = await marketSnapshot(plan.sessionDate, now, key, fetchImpl)
        // Full-feed completeness and freshness; single tickers missing are gaps, not failure.
        coverage(universe, snapshot.present, SNAPSHOT_PRESENT)
        coverage(universe, snapshot.bars, SNAPSHOT_PRICED)
        // The freshness watermark comes from eligible listed symbols only.
        let newest = -Infinity
        for (const symbol of universe.keys()) {
            const bar = snapshot.bars.get(symbol)
            if (!bar) continue
            newest = Math.max(newest, bar.updated)
            observations.push({ symbol, volume: bar.v, changePct: changePct(bar, priorBars.get(symbol)) })
        }
        const close = easternInstant(plan.sessionDate, equityCloseMinute(plan.sessionDate)! + CLOSE_PRINT)
        const tape = Math.min(now - config.delayMinutes * 60_000, close)
        if (newest < tape - STALE_MS) throw upstream()
        asOf = Math.min(newest, now)
    } else {
        const [adjusted, recorded] = await Promise.all([
            groupedDaily(plan.sessionDate, true, key, fetchImpl),
            groupedDaily(plan.sessionDate, false, key, fetchImpl),
        ])
        coverage(universe, adjusted, DAILY_COVERAGE)
        coverage(universe, recorded, DAILY_COVERAGE)
        for (const symbol of universe.keys()) {
            const bar = adjusted.get(symbol)
            // Shares actually traded: the unadjusted bar, so a later split never rescales volume.
            const volume = recorded.get(symbol)?.v ?? null
            if (bar || volume !== null) observations.push({ symbol, volume, changePct: changePct(bar, priorBars.get(symbol)) })
        }
        asOf = easternInstant(plan.sessionDate, equityCloseMinute(plan.sessionDate)!)
    }
    const ranked = rankObservations(observations)
    const winners = [...new Set([...ranked.mostActive, ...ranked.gainers, ...ranked.losers].map(row => row.symbol))]
    const resolved = await companyNames(winners).catch(() => ({} as Record<string, string>))
    const named = (rows: Observation[]): RankingRow[] =>
        rows.map(row => ({ symbol: row.symbol, name: resolved[row.symbol] ?? universe.get(row.symbol) ?? null, volume: row.volume, changePct: row.changePct }))
    return {
        sessionDate: plan.sessionDate,
        asOf: new Date(asOf).toISOString(),
        delayMinutes: config.delayMinutes,
        session: plan.session,
        mostActive: named(ranked.mostActive),
        gainers: named(ranked.gainers),
        losers: named(ranked.losers),
    }
}

function validRankings(value: unknown): value is MarketRankings {
    if (!isRecord(value) || typeof value.sessionDate !== "string" || typeof value.asOf !== "string") return false
    if (value.session !== "intraday" && value.session !== "closed" || !Number.isInteger(value.delayMinutes)) return false
    return [value.mostActive, value.gainers, value.losers].every(list => Array.isArray(list) && list.length <= LIST_SIZE)
}

const inflight = new Map<string, Promise<MarketRankings>>()

/**
 * Shared server cache: the Next data cache across instances, keyed by plan and a
 * 45-second slot so a result never outlives its session or the refresh window.
 * A failure throws and is never stored; the next request tries again.
 */
export async function marketRankingsCached(env: Env = process.env, now = Date.now(),
    fetchImpl: Fetch = (input, init) => fetch(input, init)): Promise<MarketRankings> {
    const config = massiveRankingsConfig(env)
    const plan = rankingPlan(now, config.delayMinutes)
    const slot = String(Math.floor(now / 1000 / RANKING_TTL))
    const parts = ["massive-market-rankings-v1", plan.source, plan.session, plan.sessionDate, String(config.delayMinutes), slot]
    const id = parts.join(":")
    const running = inflight.get(id)
    if (running) return running
    const task = (async () => {
        const referenceSlot = String(Math.floor(now / 1000 / REFERENCE_TTL))
        const listed = await unstable_cache(async () => [...(await listedUniverse(plan.sessionDate, config.key, fetchImpl)).entries()],
            ["massive-listed-universe-v2", plan.sessionDate, referenceSlot], { revalidate: REFERENCE_TTL })()
        if (!Array.isArray(listed) || listed.length < MIN_UNIVERSE) throw upstream()
        const universe = new Map(listed)
        const result = await unstable_cache(() => buildMarketRankings(config, plan, now, fetchImpl, universe),
            parts, { revalidate: RANKING_TTL * 2 })()
        if (!validRankings(result)) throw upstream()
        return result
    })().finally(() => inflight.delete(id))
    inflight.set(id, task)
    return task
}
