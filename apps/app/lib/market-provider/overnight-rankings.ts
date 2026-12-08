import { createHash, createHmac, randomUUID } from "node:crypto"
import { symbolProfile } from "../investing/catalog"
import { RESEARCH_CATALOG } from "../investing/research-catalog"
import { MarketUnavailable, type Acquired } from "./acquisition"
import type { MarketBar, MarketListing } from "./contracts"
import { easternInstant, equityCalendarCovers, equityClock, equityCloseMinute, previousEquitySession } from "./equity-sessions"
import { finazonBars, finazonTicker, type FinazonMarket, type HistoryReading } from "./finazon"
import { rankRows, type MarketRankings, type RankingRow } from "./finazon-rankings"

/**
 * Overnight daily rankings for GET /api/market-rankings?scope=finazon-daily.
 *
 * Between 00:15 and 09:15 New York time on a day an exchange session opens, a
 * minute tick (Supabase pg_cron + pg_net, see docs/market-rankings-overnight.md)
 * ranks the latest completed session across a frozen cohort of up to
 * `cohort_cap` U.S. common stocks. Each symbol needs the split-adjusted daily
 * bar of the exact target session and of the exact prior session from ONE
 * provider response (one split basis), fetched after the window opened, so
 * neither bar can still be forming. Progress is durable per symbol in
 * Supabase; publication is atomic and all-or-nothing. Everything here is
 * gated in the database, off by default.
 */

type RPC = (name: string, args: Record<string, unknown>) => Promise<unknown>
type Env = Readonly<Record<string, string | undefined>>

const WINDOW_OPEN = 15 // 00:15 ET
const WINDOW_CLOSE = 555 // 09:15 ET
const CATALOG_GRACE_MS = 60 * 60_000 // a refresh may page for an hour before the previous cohort is reused
const DAY_MS = 86_400_000
const SHORT_WAIT_MS = 5_000 // a rolling-window credit that frees this soon is worth waiting for
const CLAIM_BATCH = 10
const LEASE_SECONDS = 90
const TICK_BUDGET_MS = 45_000
const CATALOG_PAGES_PER_TICK = 8
const SUSPICIOUS_RATIO = 10 // a 10x day-over-day move is a split mismatch until proven otherwise
export const TICK_BEARER_CONTEXT = "finnacalc:market-rankings-tick:v1"

/** The tick bearer: an HMAC of CRON_SECRET scoped to this one route, so Vault never holds the raw secret. */
export function tickBearer(secret: string): string {
    return createHmac("sha256", secret).update(TICK_BEARER_CONTEXT).digest("hex")
}

export type OvernightWindow = {
    /** The exchange day whose session opens this morning. */
    day: string
    /** The latest completed session, the one being ranked. */
    target: string
    /** The session before it, for the change. */
    prior: string
    start: number
    deadline: number
    catalogDeadline: number
    /** The target session's actual close (13:00 on short days). */
    asOf: number
}

/** The overnight window open at `now`, or null outside it (weekends, holidays, daytime, uncovered years). */
export function overnightWindow(now: number): OvernightWindow | null {
    const { day, minute } = equityClock(now)
    if (!equityCalendarCovers(day) || equityCloseMinute(day) === null || minute < WINDOW_OPEN || minute >= WINDOW_CLOSE) return null
    const target = previousEquitySession(day)
    const prior = target && previousEquitySession(target)
    const close = target && equityCloseMinute(target)
    if (!target || !prior || !close || !equityCalendarCovers(prior)) return null
    const start = easternInstant(day, WINDOW_OPEN), deadline = easternInstant(day, WINDOW_CLOSE), asOf = easternInstant(target, close)
    if (start === null || deadline === null || asOf === null) return null
    return { day, target, prior, start, deadline, catalogDeadline: start + CATALOG_GRACE_MS, asOf }
}

// ---------------------------------------------------------------- cohort

export type CohortMember = { symbol: string; name: string }
export type CatalogRow = { symbol: string; name: string; exchange: string }

const venue = (mic: string) =>
    ["XNAS", "XNGS", "XNMS", "XNCM"].includes(mic) ? "nasdaq" : mic === "XNYS" ? "nyse" : mic === "XASE" ? "american" : mic === "ARCX" ? "arca" : "cboe"
const VENUES = ["nyse", "nasdaq", "american", "arca", "cboe"]
const stableKey = (symbol: string) => createHash("sha256").update("finnacalc:ranking-cohort:v1:" + symbol).digest("hex")
const ascii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Curated research stocks, in Finazon spelling. */
export const CURATED_SYMBOLS = [...new Set(RESEARCH_CATALOG.filter(entry => entry.kind === "stock").map(entry => finazonTicker(entry.symbol)))]

/**
 * Curated research stocks first, then the rest of the eligible catalog,
 * interleaved across listing venues in proportion to each venue's size, each
 * venue in a fixed hash order. Deterministic, and every prefix is itself the
 * same selection at a smaller cap, so the 500 fallback is the first 500 of 750.
 */
export function selectCohort(rows: readonly CatalogRow[], cap: number, curated: readonly string[] = CURATED_SYMBOLS): CohortMember[] {
    const bySymbol = new Map(rows.map(row => [row.symbol, row]))
    const chosen: CohortMember[] = []
    const taken = new Set<string>()
    for (const symbol of curated) {
        const row = bySymbol.get(symbol)
        if (!row || taken.has(symbol) || chosen.length >= cap) continue
        chosen.push({ symbol, name: row.name })
        taken.add(symbol)
    }
    const groups = new Map(VENUES.map(name => [name, [] as CatalogRow[]]))
    for (const row of rows) if (!taken.has(row.symbol)) groups.get(venue(row.exchange))!.push(row)
    for (const group of groups.values()) group.sort((a, b) => ascii(stableKey(a.symbol), stableKey(b.symbol)) || ascii(a.symbol, b.symbol))
    const used = new Map(VENUES.map(name => [name, 0]))
    while (chosen.length < cap) {
        let best: string | null = null
        for (const name of VENUES) {
            const size = groups.get(name)!.length, count = used.get(name)!
            if (count >= size) continue
            if (best === null || (count + 0.5) / size < (used.get(best)! + 0.5) / groups.get(best)!.length) best = name
        }
        if (best === null) break
        const row = groups.get(best)![used.get(best)!]
        used.set(best, used.get(best)! + 1)
        chosen.push({ symbol: row.symbol, name: row.name })
    }
    return chosen
}

// ---------------------------------------------------------------- bars

export type PairEvidence = { priorClose: number; close: number; volume: number }
/**
 * `excluded` only for an authoritative answer: a well-formed response without
 * the exact session, or a measured zero-volume session. Anything malformed,
 * duplicated or implausible stays `unresolved` and blocks publication.
 */
export type PairVerdict = { kind: "done"; evidence: PairEvidence } | { kind: "excluded" | "unresolved"; reason: string }

/**
 * The exact prior and target sessions from one daily series. Day mapping is
 * the existing daily convention (the bar's UTC date), and only the two exact
 * exchange session ids count; non-session rows (Saturdays) are ignored.
 */
export function evaluatePair(series: readonly MarketBar[], prior: string, target: string,
    malformed: ReadonlySet<string> = new Set()): PairVerdict {
    if (malformed.has(prior) || malformed.has(target)) return { kind: "unresolved", reason: "malformed_session" }
    const found = new Map<string, MarketBar[]>()
    for (const bar of series) {
        const date = bar.t.slice(0, 10)
        if (date === prior || date === target) found.set(date, [...found.get(date) ?? [], bar])
    }
    const [before, after] = [found.get(prior) ?? [], found.get(target) ?? []]
    if (before.length > 1 || after.length > 1) return { kind: "unresolved", reason: "duplicate_session" }
    if (!before.length) return { kind: "excluded", reason: "prior_missing" }
    if (!after.length) return { kind: "excluded", reason: "target_missing" }
    const [p, t] = [before[0], after[0]]
    if (!(Number.isFinite(p.c) && p.c > 0 && Number.isFinite(t.c) && t.c > 0 && Number.isFinite(t.v) && t.v >= 0))
        return { kind: "unresolved", reason: "malformed_session" }
    if (t.v === 0) return { kind: "excluded", reason: "zero_volume" }
    const ratio = t.c / p.c
    if (ratio > SUSPICIOUS_RATIO || ratio < 1 / SUSPICIOUS_RATIO) return { kind: "unresolved", reason: "suspicious_change" }
    return { kind: "done", evidence: { priorClose: p.c, close: t.c, volume: t.v } }
}

/**
 * A daily response judged as a whole: null when it is not a well-formed data
 * array, else its valid bars plus the UTC dates of rows that were present but
 * unusable (so a malformed exact session is never mistaken for an absent one).
 */
export function dailyResponse(data: unknown, now: number): { bars: MarketBar[]; malformed: Set<string> } | null {
    const rows = typeof data === "object" && data !== null ? (data as { data?: unknown }).data : undefined
    if (!Array.isArray(rows)) return null
    let bars: MarketBar[]
    try { bars = finazonBars(data, now) }
    catch (error) {
        if (error instanceof MarketUnavailable) return null
        throw error
    }
    const valid = new Set(bars.map(bar => bar.t))
    const malformed = new Set<string>()
    for (const row of rows) {
        const t = typeof row === "object" && row !== null ? Number((row as { t?: unknown }).t) : NaN
        if (!Number.isFinite(t) || t <= 0) return null
        const stamp = new Date(t * 1000)
        if (!Number.isFinite(stamp.getTime())) return null
        if (!valid.has(stamp.toISOString())) malformed.add(stamp.toISOString().slice(0, 10))
    }
    return { bars, malformed }
}

// ---------------------------------------------------------------- publication

export type EvidenceRow = { symbol: string; name: string; evidence: PairEvidence }
export type DailyRankingScope = { provider: "finazon-basic"; symbols: string[]; volumeBasis: "consolidated-daily" }

/** The same response schema as finazon-basic: every list present, prices are the target close. */
export function dailyRankings(window: Pick<OvernightWindow, "target" | "asOf">, rows: readonly EvidenceRow[]): MarketRankings {
    const measured = rows.map(row => ({
        symbol: row.symbol, name: symbolProfile(row.symbol)?.name ?? row.name, volume: row.evidence.volume,
        changePct: (row.evidence.close / row.evidence.priorClose - 1) * 100, price: row.evidence.close,
    }))
    const ranked = rankRows(measured)
    const out = (list: typeof measured): RankingRow[] =>
        list.map(row => ({ symbol: row.symbol, name: row.name, volume: row.volume, changePct: row.changePct, price: row.price }))
    return {
        sessionDate: window.target,
        asOf: new Date(window.asOf).toISOString(),
        delayMinutes: 0,
        session: "closed",
        mostActive: out(ranked.mostActive),
        movers: out(ranked.movers),
        gainers: out(ranked.gainers),
        losers: out(ranked.losers),
        scope: { provider: "finazon-basic", symbols: measured.map(row => row.symbol).sort(ascii), volumeBasis: "consolidated-daily" },
    }
}

type Served = { serveEnabled?: boolean; approvedTarget?: string | null; payload?: unknown }

/** The approved snapshot when serving is on, else null (the caller answers as finazon-basic). */
export function servedSnapshot(state: Served | null): MarketRankings | null {
    if (!state?.serveEnabled || !state.approvedTarget) return null
    const payload = state.payload as MarketRankings | null | undefined
    const lists = [payload?.mostActive, payload?.movers, payload?.gainers, payload?.losers]
    if (!payload || payload.sessionDate !== state.approvedTarget || payload.session !== "closed"
        || payload.scope?.provider !== "finazon-basic" || payload.scope.volumeBasis !== "consolidated-daily"
        || !Array.isArray(payload.scope.symbols) || !lists.every(Array.isArray) || !Number.isFinite(Date.parse(payload.asOf))) return null
    return payload
}

export async function servedDailyRankings(rpc: RPC | null): Promise<MarketRankings | null> {
    if (!rpc) return null
    return servedSnapshot(await rpc("market_ranking_served", {}) as Served | null)
}

// ---------------------------------------------------------------- tick

type Settings = { scan_enabled: boolean; cohort_cap: number }
type Catalog = { next_page: number; eligible: number; completed_at: string | null; failed_at: string | null }
type Run = { status: string; counts: { pending: number; done: number; excluded: number; transport: number } }
type State = { settings: Settings; run: Run | null; catalog: Catalog | null; cohort: { members: CohortMember[] } | null }
type Claimed = { symbol: string; name: string }

export type OvernightMarket = Pick<FinazonMarket, "catalogPageCounted" | "dailyPair" | "cachedHistory">
export type TickDeps = {
    rpc: RPC
    market: OvernightMarket
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    env?: Env
    budgetMs?: number
}
export type TickResult = { status: string; target?: string; [key: string]: unknown }

function retryAtMs(error: MarketUnavailable): number | null {
    if (error.retryAt) return error.retryAt * 1000
    return error.cooldown > 0 ? Date.now() + error.cooldown * 1000 : null
}

/**
 * One bounded pass. Safe to overlap with itself: catalog pages are idempotent,
 * symbols are leased, publication is first-wins in one transaction.
 */
export async function overnightTick(deps: TickDeps): Promise<TickResult> {
    const now = deps.now ?? Date.now
    const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
    const env = deps.env ?? process.env
    const started = now()
    const budgetEnd = started + (deps.budgetMs ?? TICK_BUDGET_MS)
    const { rpc, market } = deps
    const state = async (target: string | null) => await rpc("market_ranking_state", { p_target: target }) as State

    if (!(await state(null)).settings?.scan_enabled) return { status: "disabled" }
    await rpc("market_ranking_expire", {})
    const window = overnightWindow(started)
    if (!window) return { status: "outside_window" }
    const { target, prior } = window
    let current = await state(target)
    if (!current.settings.scan_enabled) return { status: "disabled" }
    const timeLeft = () => Math.min(budgetEnd, window.deadline) - now()

    // A run's capacity problem is never an error: stop and let the next tick resume.
    async function attempt<T>(load: () => Promise<T>): Promise<{ value: T } | { limited: true } | { failed: MarketUnavailable }> {
        for (let tries = 0; ; tries++) {
            try { return { value: await load() } }
            catch (error) {
                if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
                if (error.reason !== "capacity") return { failed: error }
                const at = retryAtMs(error)
                const wait = at === null ? Infinity : at - now()
                if (tries > 0 || wait > SHORT_WAIT_MS || wait + 250 > timeLeft()) return { limited: true }
                await sleep(Math.max(0, wait) + 250)
            }
        }
    }

    if (!current.run) {
        const cap = current.settings.cohort_cap
        let catalog = current.catalog
        const previous = current.cohort?.members?.length ? current.cohort.members : null
        const pagingUntil = previous ? window.catalogDeadline : window.deadline
        let page = catalog?.next_page ?? 0
        for (let pages = 0; !catalog?.completed_at && !catalog?.failed_at && pages < CATALOG_PAGES_PER_TICK
            && now() < pagingUntil && timeLeft() > 5_000; pages++) {
            const result = await attempt(() => market.catalogPageCounted(page))
            if ("limited" in result) break
            if ("failed" in result) {
                // Transport trouble leaves the page pending for the next tick; only a
                // request the provider can never answer closes the import.
                if (result.failed.reason === "unsupported")
                    catalog = await rpc("market_ranking_catalog_fail", { p_target: target, p_reason: "catalog_unsupported" }) as Catalog
                break
            }
            const { listings, rawCount, pageSize } = result.value
            await ingestReference(rpc, listings, env)
            catalog = await rpc("market_ranking_catalog_page", {
                p_target: target, p_page: page, p_rows: listings, p_raw_count: rawCount, p_page_size: pageSize,
            }) as Catalog
            if (!catalog) throw new MarketUnavailable("upstream")
            page = catalog.next_page
        }
        let members: CohortMember[] | null = null
        let source: "fresh" | "reused" = "fresh"
        if (catalog?.completed_at && !catalog.failed_at && catalog.eligible > 0) {
            members = selectCohort(await rpc("market_ranking_catalog_rows", { p_target: target }) as CatalogRow[], cap)
        } else if (previous && (catalog?.failed_at || now() >= window.catalogDeadline)) {
            members = previous.slice(0, cap)
            source = "reused"
        }
        if (!members?.length) return { status: "catalog", target, nextPage: catalog?.next_page ?? 0, failed: !!catalog?.failed_at }
        const frozen = await rpc("market_ranking_freeze", {
            p_target: target, p_window_start: new Date(window.start).toISOString(),
            p_deadline: new Date(window.deadline).toISOString(), p_cap: cap, p_source: source, p_members: members,
        }) as { status: string }
        if (frozen.status !== "frozen" && frozen.status !== "exists") return { status: "freeze_" + frozen.status, target }
        current = await state(target)
        if (!current.run) return { status: "freeze_missing", target }
    }
    if (current.run!.status !== "collecting") return { status: current.run!.status, target }

    let fetched = 0, reused = 0, limited = false
    while (!limited && timeLeft() > 2_000) {
        const lease = randomUUID()
        const claimed = await rpc("market_ranking_claim", {
            p_target: target, p_lease: lease, p_limit: CLAIM_BATCH, p_seconds: LEASE_SECONDS,
        }) as Claimed[]
        if (!claimed?.length) break
        const record = (item: Claimed, outcome: string, evidence: PairEvidence | null = null, reason: string | null = null, backoff = 0) =>
            rpc("market_ranking_record", {
                p_target: target, p_symbol: item.symbol, p_lease: lease, p_outcome: outcome,
                p_evidence: evidence, p_reason: reason, p_backoff: backoff,
            })
        // Reuse: the canonical split-adjusted daily chart entry, read without
        // spending quota, only when fetched after this window opened and only
        // when it holds both exact sessions (one response, one split basis).
        let cached: (HistoryReading | null)[] = []
        try {
            cached = await market.cachedHistory(claimed.map(item => item.symbol), "1Day", new Date(started - 30 * DAY_MS), 400, "split")
        } catch (error) {
            if (!(error instanceof MarketUnavailable) || error.reason === "configuration") throw error
        }
        for (const [index, item] of claimed.entries()) {
            if (limited || timeLeft() <= 2_000) { await record(item, "release"); continue }
            const reading = cached[index]
            if (reading && reading.fetchedAt * 1000 >= window.start) {
                const verdict = evaluatePair(reading.series, prior, target)
                if (verdict.kind === "done") { await record(item, "done", verdict.evidence); reused++; continue }
            }
            const result = await attempt(() => market.dailyPair(item.symbol, prior, target))
            if ("limited" in result) { limited = true; await record(item, "release"); continue }
            if ("failed" in result) {
                if (result.failed.reason === "unsupported") await record(item, "excluded", null, "unsupported_symbol")
                else await record(item, "transport", null, "transport_" + result.failed.reason, 60)
                continue
            }
            fetched++
            const value: Acquired = result.value
            if ((value.fetchedAt ?? 0) * 1000 < window.start) { await record(item, "transport", null, "transport_unfinalized", 60); continue }
            const response = dailyResponse(value.data, now())
            if (!response) { await record(item, "transport", null, "transport_malformed", 60); continue }
            const verdict = evaluatePair(response.bars, prior, target, response.malformed)
            if (verdict.kind === "done") await record(item, "done", verdict.evidence)
            else if (verdict.kind === "excluded") await record(item, "excluded", null, verdict.reason)
            else await record(item, "transport", null, verdict.reason, 300)
        }
    }

    current = await state(target)
    const run = current.run!
    if (run.status !== "collecting" || run.counts.pending > 0) {
        return { status: run.status === "collecting" ? "collecting" : run.status, target, fetched, reused, limited, ...run.counts }
    }
    const evidence = await rpc("market_ranking_evidence", { p_target: target }) as EvidenceRow[]
    const published = await rpc("market_ranking_publish", {
        p_target: target, p_prior: prior, p_payload: dailyRankings(window, evidence),
    }) as { status: string; streak?: number; approved?: boolean }
    return { ...published, target, fetched, reused, measured: evidence.length }
}

/** The same rows also refresh the shared reference index the search routes read. */
async function ingestReference(rpc: RPC, listings: MarketListing[], env: Env) {
    const configured = String(env.FINAZON_CACHE_RETENTION_SECONDS ?? "129600")
    const seconds = /^\d+$/.test(configured) ? Math.min(172800, Number(configured)) : 129600
    if (seconds > 0 && listings.length) await rpc("market_reference_ingest", { p_rows: listings, p_retention: seconds })
}
