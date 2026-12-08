import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { MarketAcquisition, MarketUnavailable, type Acquired } from "../market-provider/acquisition"
import type { MarketBar, MarketListing } from "../market-provider/contracts"
import { FinazonMarket, type HistoryReading } from "../market-provider/finazon"
import {
    CURATED_SYMBOLS, dailyRankings, dailyResponse, evaluatePair, overnightTick, overnightWindow, selectCohort,
    servedSnapshot, tickBearer, type CatalogRow, type OvernightMarket,
} from "../market-provider/overnight-rankings"

const routeDeps = vi.hoisted(() => ({ rpc: null as null | ((name: string, args: Record<string, unknown>) => Promise<unknown>), basic: vi.fn() }))
vi.mock("../market-provider/acquisition", async original => ({
    ...await original<typeof import("../market-provider/acquisition")>(),
    marketDatabase: () => routeDeps.rpc,
}))
vi.mock("../market-provider/finazon-rankings", async original => ({
    ...await original<typeof import("../market-provider/finazon-rankings")>(),
    sharedMarketRankings: routeDeps.basic,
}))
vi.mock("../market-provider/production", () => ({ productionMarket: () => ({ configured: false }) }))

const at = (iso: string) => Date.parse(iso)
const iso = (time: number) => new Date(time).toISOString()
/** Finazon daily rows are stamped at New York midnight (05:00Z in winter); Saturdays appear too. */
const dailyRow = (date: string, c: number, v = 1000, extra: Record<string, unknown> = {}) =>
    ({ t: at(date + "T05:00:00Z") / 1000, o: c, h: c, l: c, c, v, ...extra })
const bar = (date: string, c: number, v = 1000): MarketBar => ({ t: date + "T05:00:00.000Z", o: c, h: c, l: c, c, v })

afterEach(() => { vi.unstubAllEnvs(); routeDeps.rpc = null; routeDeps.basic.mockReset() })

describe("overnight window", () => {
    it("opens 00:15-09:15 New York on a session day and targets the latest completed session", () => {
        expect(overnightWindow(at("2026-12-08T05:14:59Z"))).toBeNull()
        const tuesday = overnightWindow(at("2026-12-08T05:15:00Z"))!
        expect(tuesday).toMatchObject({ day: "2026-12-08", target: "2026-12-07", prior: "2026-12-04" })
        expect([iso(tuesday.start), iso(tuesday.deadline), iso(tuesday.asOf)])
            .toEqual(["2026-12-08T05:15:00.000Z", "2026-12-08T14:15:00.000Z", "2026-12-07T21:00:00.000Z"])
        expect(overnightWindow(at("2026-12-08T14:15:00Z"))).toBeNull()
        expect(overnightWindow(at("2026-12-07T06:00:00Z"))).toMatchObject({ target: "2026-12-04", prior: "2026-12-03" })
    })

    it("skips weekends and holidays, and handles DST and short sessions", () => {
        expect(overnightWindow(at("2026-12-05T06:00:00Z"))).toBeNull() // Saturday
        expect(overnightWindow(at("2026-12-25T06:00:00Z"))).toBeNull() // Christmas
        const afterChristmas = overnightWindow(at("2026-12-28T06:00:00Z"))!
        expect(afterChristmas).toMatchObject({ target: "2026-12-24", prior: "2026-12-23" })
        expect(iso(afterChristmas.asOf)).toBe("2026-12-24T18:00:00.000Z") // 13:00 ET early close
        expect(overnightWindow(at("2026-11-27T06:00:00Z"))).toMatchObject({ target: "2026-11-25", prior: "2026-11-24" })
        expect(iso(overnightWindow(at("2026-03-09T04:15:00Z"))!.start)).toBe("2026-03-09T04:15:00.000Z") // EDT
        expect(overnightWindow(at("2026-03-09T04:14:00Z"))).toBeNull()
        expect(iso(overnightWindow(at("2026-11-02T05:15:00Z"))!.start)).toBe("2026-11-02T05:15:00.000Z") // EST
        expect(overnightWindow(at("2026-01-20T06:00:00Z"))).toMatchObject({ target: "2026-01-16" }) // after MLK day
        expect(overnightWindow(at("2029-01-03T06:00:00Z"))).toBeNull() // calendar not authoritative
    })
})

describe("cohort selection", () => {
    const rows: CatalogRow[] = [
        ...Array.from({ length: 60 }, (_, i) => ({ symbol: "N" + i, name: "N" + i, exchange: "XNAS" })),
        ...Array.from({ length: 30 }, (_, i) => ({ symbol: "Y" + i, name: "Y" + i, exchange: "XNYS" })),
        ...Array.from({ length: 10 }, (_, i) => ({ symbol: "A" + i, name: "A" + i, exchange: "XASE" })),
        { symbol: "AAPL", name: "Apple", exchange: "XNGS" }, { symbol: "JPM", name: "JPMorgan", exchange: "XNYS" },
    ]

    it("puts curated research stocks first, then interleaves venues in proportion, deterministically", () => {
        const cohort = selectCohort(rows, 52)
        expect(CURATED_SYMBOLS).toEqual(expect.arrayContaining(["AAPL", "JPM", "BRK.B"]))
        expect(cohort.slice(0, 2).map(m => m.symbol).sort()).toEqual(["AAPL", "JPM"])
        const rest = cohort.slice(2)
        const count = (prefix: string) => rest.filter(m => m.symbol.startsWith(prefix)).length
        expect([count("N"), count("Y"), count("A")]).toEqual([30, 15, 5])
        expect(selectCohort([...rows].reverse(), 52)).toEqual(cohort)
    })

    it("is prefix-stable, so the 500 fallback is the first part of the 750 cohort", () => {
        expect(selectCohort(rows, 20)).toEqual(selectCohort(rows, 52).slice(0, 20))
        expect(selectCohort(rows, 750)).toHaveLength(rows.length) // a smaller valid universe ranks all of it
        expect(selectCohort(rows, 1, ["JPM", "AAPL"]).map(m => m.symbol)).toEqual(["JPM"])
    })
})

describe("exact-session daily bars", () => {
    it("pairs Friday and Monday across a Saturday row, by the bar's UTC date", () => {
        const verdict = evaluatePair([bar("2026-12-04", 100), bar("2026-12-05", 999, 1), bar("2026-12-07", 103, 500)], "2026-12-04", "2026-12-07")
        expect(verdict).toEqual({ kind: "done", evidence: { priorClose: 100, close: 103, volume: 500 } })
    })

    it("excludes only an authoritative absence or a measured zero-volume session", () => {
        expect(evaluatePair([bar("2026-12-07", 103)], "2026-12-04", "2026-12-07")).toEqual({ kind: "excluded", reason: "prior_missing" })
        expect(evaluatePair([bar("2026-12-04", 100)], "2026-12-04", "2026-12-07")).toEqual({ kind: "excluded", reason: "target_missing" })
        expect(evaluatePair([bar("2026-12-04", 100), bar("2026-12-07", 103, 0)], "2026-12-04", "2026-12-07"))
            .toEqual({ kind: "excluded", reason: "zero_volume" })
    })

    it("leaves malformed, duplicated and implausible evidence unresolved", () => {
        const now = at("2026-12-08T06:00:00Z")
        const malformed = dailyResponse({ data: [dailyRow("2026-12-04", 100), dailyRow("2026-12-07", 103, 10, { h: 1 })] }, now)!
        expect(malformed.malformed).toEqual(new Set(["2026-12-07"]))
        expect(evaluatePair(malformed.bars, "2026-12-04", "2026-12-07", malformed.malformed).kind).toBe("unresolved")
        expect(dailyResponse({ data: [dailyRow("2026-12-07", -1)] }, now)).toBeNull() // nothing usable at all
        expect(dailyResponse({ message: "error" }, now)).toBeNull()
        expect(dailyResponse({ data: [] }, now)).toEqual({ bars: [], malformed: new Set() }) // well-formed and empty
        expect(evaluatePair([bar("2026-12-04", 10), bar("2026-12-07", 101)], "2026-12-04", "2026-12-07"))
            .toEqual({ kind: "unresolved", reason: "suspicious_change" })
        expect(evaluatePair([bar("2026-12-04", 100), { ...bar("2026-12-07", 101), t: "2026-12-07T21:00:00.000Z" }, bar("2026-12-07", 102)],
            "2026-12-04", "2026-12-07").kind).toBe("unresolved")
    })

    it("requests one date-pinned split-adjusted daily window on the supporting tier", async () => {
        const args: Record<string, unknown>[] = []
        const fetched: URLSearchParams[] = []
        const rpc = async (name: string, input: Record<string, unknown>) => {
            if (name === "market_acquire") { args.push(input); return { status: "claimed" } }
            return true
        }
        const fetcher = (async (url: string) => {
            fetched.push(new URL(url).searchParams)
            return Response.json({ data: [dailyRow("2026-12-04", 100), dailyRow("2026-12-05", 100), dailyRow("2026-12-07", 101)] })
        }) as typeof fetch
        const env = { FINAZON_API_KEY: "fixture" }
        const market = new FinazonMarket(new MarketAcquisition(rpc, env), fetcher, env, () => at("2026-12-08T06:00:00Z"))
        await market.dailyPair("AAPL", "2026-12-04", "2026-12-07")
        await market.dailyPair("BRK-B", "2026-12-07", "2026-12-08")
        expect(Object.fromEntries(fetched[0])).toEqual({ ticker: "AAPL", interval: "1d", order: "asc", prepost: "false", adjust: "splits",
            start_at: String(at("2026-12-04T00:00:00Z") / 1000), end_at: String(at("2026-12-08T00:00:00Z") / 1000 - 1), page: "0", page_size: "4" })
        expect([fetched[1].get("ticker"), fetched[1].get("page_size")]).toEqual(["BRK.B", "2"])
        expect(args.map(a => [a.p_limit, a.p_priority])).toEqual([[2, 0], [2, 0]]) // default 4/min minus the 2 reserved for users
        await expect(market.dailyPair("AAPL", "2026-12-07", "2026-12-04")).rejects.toThrow(MarketUnavailable)
    })
})

describe("daily response schema", () => {
    const window = { target: "2026-12-07", asOf: at("2026-12-07T21:00:00Z") }
    const row = (symbol: string, priorClose: number, close: number, volume: number) => ({ symbol, name: symbol + " Inc", evidence: { priorClose, close, volume } })

    it("keeps the finazon-basic shape with strict lists, per-row price and the measured scope", () => {
        const body = dailyRankings(window, [row("UP", 100, 110, 5), row("DN", 100, 95, 9), row("FLAT", 100, 100, 7), row("AAPL", 100, 101, 1)])
        expect(body).toMatchObject({ sessionDate: "2026-12-07", asOf: "2026-12-07T21:00:00.000Z", delayMinutes: 0, session: "closed",
            scope: { provider: "finazon-basic", symbols: ["AAPL", "DN", "FLAT", "UP"], volumeBasis: "consolidated-daily" } })
        expect(body.mostActive.map(r => r.symbol)).toEqual(["DN", "FLAT", "UP"])
        expect(body.gainers.map(r => r.symbol)).toEqual(["UP", "AAPL"])
        expect(body.losers.map(r => r.symbol)).toEqual(["DN"])
        expect(body.movers.map(r => r.symbol)).toEqual(["UP", "DN", "AAPL"])
        expect(body.gainers[0]).toEqual({ symbol: "UP", name: "UP Inc", volume: 5, changePct: expect.closeTo(10, 9), price: 110 })
        expect(body.gainers[1].name).toBe("Apple Inc.") // the curated profile name wins
    })

    it("serves only an approved snapshot with serving on", () => {
        const payload = dailyRankings(window, [row("UP", 100, 110, 5)])
        expect(servedSnapshot({ serveEnabled: true, approvedTarget: "2026-12-07", payload })).toEqual(payload)
        expect(servedSnapshot({ serveEnabled: false, approvedTarget: "2026-12-07", payload })).toBeNull()
        expect(servedSnapshot({ serveEnabled: true, approvedTarget: null, payload: null })).toBeNull()
        expect(servedSnapshot({ serveEnabled: true, approvedTarget: "2026-12-08", payload })).toBeNull()
        expect(servedSnapshot(null)).toBeNull()
    })
})

describe("routes", () => {
    const request = (path: string, headers: Record<string, string> = {}) => new NextRequest("https://app.finnacalc.com" + path, { headers })
    const basic = { sessionDate: "2026-12-08", scope: { provider: "finazon-basic", symbols: ["AAPL"], volumeBasis: "regular-session-feed" } }

    it("serves the approved daily snapshot read-only, and otherwise answers exactly as finazon-basic", async () => {
        const { GET } = await import("../../app/api/market-rankings/route")
        const payload = dailyRankings({ target: "2026-12-04", asOf: at("2026-12-04T21:00:00Z") },
            [{ symbol: "UP", name: "Up", evidence: { priorClose: 1, close: 2, volume: 3 } }])
        const calls: string[] = []
        routeDeps.rpc = async name => { calls.push(name); return { serveEnabled: true, approvedTarget: "2026-12-04", payload } }
        routeDeps.basic.mockResolvedValue(basic)
        const daily = await GET(request("/api/market-rankings?scope=finazon-daily"))
        expect(await daily.json()).toEqual(payload)
        expect(daily.headers.get("X-Finna-Volume-Scope")).toBe("consolidated-daily")
        expect(calls).toEqual(["market_ranking_served"])
        expect(routeDeps.basic).not.toHaveBeenCalled()

        routeDeps.rpc = async () => ({ serveEnabled: true, approvedTarget: null, payload: null })
        const fallback = await GET(request("/api/market-rankings?scope=finazon-daily"))
        expect([fallback.status, fallback.headers.get("X-Finna-Volume-Scope")]).toEqual([200, "regular-session-feed"])
        expect(await fallback.json()).toEqual(basic)
        routeDeps.rpc = async () => { throw new MarketUnavailable("configuration") }
        expect(await (await GET(request("/api/market-rankings?scope=finazon-daily"))).json()).toEqual(basic)

        routeDeps.rpc = async name => { calls.push(name); return null }
        calls.length = 0
        expect(await (await GET(request("/api/market-rankings?scope=finazon-basic"))).json()).toEqual(basic)
        expect(calls).toEqual([]) // the legacy scope never reads the daily tables
        expect((await GET(request("/api/market-rankings"))).status).toBe(503)
    })

    it("accepts only the derived tick bearer, and hands Supabase only that derived value", async () => {
        vi.stubEnv("CRON_SECRET", "fixture-cron")
        const tick = (await import("../../app/api/cron/market-rankings/route")).POST
        const bootstrap = (await import("../../app/api/cron/market-rankings-bootstrap/route")).GET
        const derived = tickBearer("fixture-cron")
        expect(derived).toMatch(/^[0-9a-f]{64}$/)
        expect(derived).not.toContain("fixture-cron")
        expect((await tick(request("/api/cron/market-rankings", { Authorization: "Bearer fixture-cron" }))).status).toBe(401)
        expect((await tick(request("/api/cron/market-rankings", { Authorization: "Bearer " + derived }))).status).toBe(503) // authorized, not configured
        expect((await bootstrap(request("/api/cron/market-rankings-bootstrap", { Authorization: "Bearer " + derived }))).status).toBe(401)
        const seen: unknown[] = []
        routeDeps.rpc = async (name, args) => { seen.push([name, args]); return "scheduled" }
        const response = await bootstrap(request("/api/cron/market-rankings-bootstrap", { Authorization: "Bearer fixture-cron" }))
        expect(await response.json()).toEqual({ status: "scheduled" })
        expect(seen).toEqual([["market_ranking_scheduler", { p_bearer: derived }]])
    })
})

// ------------------------------------------------------------------ tick against the real SQL
// Runs when FINNACALC_PGLITE names @electric-sql/pglite's dist/index.js (see docs/market-rankings-overnight.md).

const PGLITE = process.env.FINNACALC_PGLITE

type Behavior = "ok" | "absent" | "transport" | "malformed" | "zero" | { capacityIn: number; then?: Behavior }
type Fixture = { rows: MarketListing[]; pages?: number; behavior?: Record<string, Behavior>; cached?: Record<string, HistoryReading> }

describe.skipIf(!PGLITE)("overnight tick on PGlite", () => {
    let db: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; exec: (sql: string) => Promise<unknown>; close: () => Promise<void> }
    let clock = 0
    const rpc = async (name: string, args: Record<string, unknown>) => {
        await db.query("select set_config('test.now', $1, false)", [iso(clock)])
        const keys = Object.keys(args)
        const values = keys.map(key => args[key] !== null && typeof args[key] === "object" ? JSON.stringify(args[key]) : args[key])
        const sql = `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")}) as result`
        return (await db.query(sql, values)).rows[0].result
    }
    const admin = (sql: string) => db.query(sql)
    const settings = async () => (await admin("select * from market_ranking_settings")).rows[0]
    const item = async (target: string) => (await admin(`select symbol, status, reason, transport_failures from market_ranking_item
        where target = '${target}' order by symbol`)).rows

    function market(fixture: Fixture, now: () => number) {
        const pairs: string[] = []
        const pages: number[] = []
        const sessions: Record<string, string[]> = {}
        const fake: OvernightMarket = {
            async catalogPageCounted(page) {
                pages.push(page)
                const count = fixture.pages ?? 1, size = Math.ceil(fixture.rows.length / count)
                const listings = page < count ? fixture.rows.slice(page * size, page * size + size) : []
                return { listings, rawCount: page < count - 1 ? 1000 : listings.length, pageSize: 1000 }
            },
            async dailyPair(symbol, prior, target) {
                pairs.push(symbol)
                sessions[symbol] = [prior, target]
                let behavior = fixture.behavior?.[symbol] ?? "ok"
                if (typeof behavior === "object") {
                    const wait = behavior.capacityIn
                    fixture.behavior![symbol] = behavior.then ?? "ok"
                    throw new MarketUnavailable("capacity", 0, (now() + wait) / 1000)
                }
                if (behavior === "transport") throw new MarketUnavailable("upstream")
                const fetchedAt = Math.floor(now() / 1000)
                const base = 100 + symbol.charCodeAt(0) % 7
                const rows = behavior === "absent" ? [dailyRow(target, base + 1)]
                    : behavior === "malformed" ? [dailyRow(prior, base), dailyRow(target, base, 5, { l: base * 2 })]
                    : [dailyRow(prior, base), dailyRow("2026-12-05", 1, 1), dailyRow(target, base + (symbol.length % 3) - 1, behavior === "zero" ? 0 : 10 * symbol.length)]
                return { data: { data: rows }, fetchedAt, expiresAt: fetchedAt + 60 } satisfies Acquired
            },
            async cachedHistory(symbols) { return symbols.map(symbol => fixture.cached?.[symbol] ?? null) },
        }
        return { fake, pairs, pages, sessions }
    }
    const listing = (symbol: string, exchange = "XNYS"): MarketListing => ({ symbol, name: symbol + " Corp", exchange, assetType: "COMMON_STOCK" })
    const tick = (fake: OvernightMarket, extra: { sleep?: (ms: number) => Promise<void>; budgetMs?: number } = {}) =>
        overnightTick({ rpc, market: fake, now: () => clock, sleep: extra.sleep ?? (async ms => { clock += ms }), env: {}, budgetMs: extra.budgetMs })

    beforeEach(async () => {
        const { PGlite } = await import(pathToFileURL(PGLITE!).href)
        db = new PGlite()
        await db.exec("create role anon; create role authenticated; create role service_role;")
        await db.exec(await readFile(new URL("../../supabase/market_acquisition.sql", import.meta.url), "utf8"))
        await db.exec(await readFile(new URL("../../supabase/market_rankings_daily.sql", import.meta.url), "utf8"))
        await db.exec(`create or replace function public.market_ranking_clock() returns timestamptz language sql volatile
            as $$ select current_setting('test.now')::timestamptz $$;`)
    })
    afterEach(async () => { await db.close() })

    it("does nothing with the scan gate off or outside the window", async () => {
        clock = at("2026-12-08T06:00:00Z")
        const { fake, pairs, pages } = market({ rows: [listing("AAA")] }, () => clock)
        expect(await tick(fake)).toEqual({ status: "disabled" })
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-08T15:00:00Z")
        expect(await tick(fake)).toEqual({ status: "outside_window" })
        expect([pairs, pages]).toEqual([[], []])
    })

    it("bootstraps the catalog from zero, fetches exact sessions across a Saturday, excludes absent and zero, publishes once", async () => {
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-07T06:00:00Z") // Monday morning ranks Friday against Thursday
        const rows = [listing("AAPL", "XNGS"), listing("BBB"), listing("CCC", "XNAS"), listing("DDD"), listing("EEE", "XASE")]
        const fixture: Fixture = { rows, pages: 3, behavior: { DDD: "absent", EEE: "zero" } }
        const { fake, pairs, pages, sessions } = market(fixture, () => clock)
        const result = await tick(fake)
        expect(pages).toEqual([0, 1, 2])
        expect(result).toMatchObject({ status: "published", target: "2026-12-04", streak: 1, approved: false, measured: 3 })
        expect(new Set(pairs)).toEqual(new Set(["AAPL", "BBB", "CCC", "DDD", "EEE"]))
        expect(pairs).toHaveLength(5) // one request per cold symbol
        expect(sessions.AAPL).toEqual(["2026-12-03", "2026-12-04"])
        expect(await item("2026-12-04")).toEqual([
            { symbol: "AAPL", status: "done", reason: null, transport_failures: 0 },
            { symbol: "BBB", status: "done", reason: null, transport_failures: 0 },
            { symbol: "CCC", status: "done", reason: null, transport_failures: 0 },
            { symbol: "DDD", status: "excluded", reason: "prior_missing", transport_failures: 0 },
            { symbol: "EEE", status: "excluded", reason: "zero_volume", transport_failures: 0 },
        ])
        const snapshot = (await admin("select payload from market_ranking_snapshot")).rows[0].payload as { scope: { symbols: string[] }; asOf: string }
        expect([snapshot.scope.symbols, snapshot.asOf]).toEqual([["AAPL", "BBB", "CCC"], "2026-12-04T21:00:00.000Z"])
        expect(await tick(fake)).toMatchObject({ status: "published" }) // later ticks change nothing
        expect(pairs).toHaveLength(5)
        // The same pages refreshed the shared reference index the search routes read.
        expect((await admin("select market_reference(array['AAPL'], null) as r")).rows[0].r).toHaveLength(1)
    })

    it("treats transport and malformed answers as unresolved: retries, never excludes, misses at the deadline", async () => {
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-08T06:00:00Z")
        const fixture: Fixture = { rows: [listing("AAA"), listing("BBB")], behavior: { AAA: "transport", BBB: "malformed" } }
        const { fake, pairs } = market(fixture, () => clock)
        expect(await tick(fake)).toMatchObject({ status: "collecting", pending: 2, transport: 2 })
        clock += 30_000
        await tick(fake)
        expect(pairs).toHaveLength(2) // back-off holds
        fixture.behavior = {}
        clock += 300_000
        expect(await tick(fake)).toMatchObject({ status: "published", streak: 1, measured: 2 })
        expect((await item("2026-12-07")).map(r => r.transport_failures)).toEqual([1, 1])

        // Next night nothing resolves before 09:15: a miss, no publication, cap falls to 500 before promotion.
        clock = at("2026-12-09T06:00:00Z")
        fixture.behavior = { AAA: "transport" }
        await tick(fake)
        clock = at("2026-12-09T14:16:00Z")
        expect(await tick(fake)).toEqual({ status: "outside_window" })
        const after = await settings()
        expect([after.streak_count, after.cohort_cap]).toEqual([0, 500])
        expect((await admin("select status from market_ranking_run where target = '2026-12-08'")).rows[0].status).toBe("missed")
        expect((await admin("select count(*)::int as n from market_ranking_snapshot where target = '2026-12-08'")).rows[0].n).toBe(0)
    })

    it("waits briefly for a credit about to free, otherwise stops and resumes in cohort order", async () => {
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-08T06:00:00Z")
        const rows = [listing("AAA"), listing("BBB"), listing("CCC")]
        const [one, two, three] = selectCohort(rows, 750).map(m => m.symbol) // cohort order
        const fixture: Fixture = { rows, behavior: { [one]: { capacityIn: 1_500 }, [two]: { capacityIn: 40_000 } } }
        const { fake, pairs } = market(fixture, () => clock)
        const slept: number[] = []
        const first = await tick(fake, { sleep: async ms => { slept.push(ms); clock += ms } })
        expect(slept).toEqual([1_750])
        expect(first).toMatchObject({ status: "collecting", limited: true, pending: 2 })
        expect(pairs).toEqual([one, one, two])
        clock += 60_000
        expect(await tick(fake)).toMatchObject({ status: "published", measured: 3 })
        expect(pairs).toEqual([one, one, two, two, three])
    })

    it("reuses a finalized cached daily series and refetches one fetched before the window", async () => {
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-08T06:00:00Z")
        const reading = (fetchedAt: string): HistoryReading => ({ series: [bar("2026-12-04", 50), bar("2026-12-05", 1), bar("2026-12-07", 55)],
            fetchedAt: at(fetchedAt) / 1000, expiresAt: at(fetchedAt) / 1000 + 60 })
        const fixture: Fixture = { rows: [listing("AAA"), listing("BBB")],
            cached: { AAA: reading("2026-12-08T05:20:00Z"), BBB: reading("2026-12-07T20:00:00Z") } }
        const { fake, pairs } = market(fixture, () => clock)
        expect(await tick(fake)).toMatchObject({ status: "published", reused: 1, fetched: 1 })
        expect(pairs).toEqual(["BBB"])
    })

    it("overlapping ticks never fetch a symbol twice and publish exactly once", async () => {
        await admin("update market_ranking_settings set scan_enabled = true")
        clock = at("2026-12-08T06:00:00Z")
        const rows = Array.from({ length: 25 }, (_, i) => listing("S" + String(i).padStart(2, "0")))
        const { fake, pairs } = market({ rows }, () => clock)
        const results = await Promise.all([tick(fake), tick(fake), tick(fake)])
        expect(pairs).toHaveLength(25)
        expect(new Set(pairs).size).toBe(25)
        expect(results.filter(r => r.status === "published" && r.streak === 1)).toHaveLength(1)
        expect((await admin("select count(*)::int as n from market_ranking_snapshot")).rows[0].n).toBe(1)
    })

    it("promotes on the third consecutive on-time run and keeps serving it read-only after a miss", async () => {
        await admin("update market_ranking_settings set scan_enabled = true, serve_enabled = true")
        const fixture: Fixture = { rows: [listing("AAA"), listing("BBB")] }
        const { fake } = market(fixture, () => clock)
        const nights = ["2026-12-08", "2026-12-09", "2026-12-10"]
        const outcomes = []
        for (const night of nights) {
            clock = at(night + "T06:00:00Z")
            outcomes.push(await tick(fake))
        }
        expect(outcomes.map(o => [o.target, o.streak, o.approved])).toEqual([
            ["2026-12-07", 1, false], ["2026-12-08", 2, false], ["2026-12-09", 3, true]])
        const served = servedSnapshot(await rpc("market_ranking_served", {}) as never)!
        expect(served.sessionDate).toBe("2026-12-09")

        clock = at("2026-12-11T06:00:00Z")
        fixture.behavior = { AAA: "transport" }
        await tick(fake)
        clock = at("2026-12-11T14:20:00Z")
        await tick(fake)
        const after = await settings()
        expect([after.streak_count, after.cohort_cap]).toEqual([0, 750]) // promoted: no automatic cap change
        const before = JSON.stringify(await admin("select * from market_ranking_snapshot order by target"))
        expect(servedSnapshot(await rpc("market_ranking_served", {}) as never)!.sessionDate).toBe("2026-12-09")
        expect(JSON.stringify(await admin("select * from market_ranking_snapshot order by target"))).toBe(before)
    })
})
