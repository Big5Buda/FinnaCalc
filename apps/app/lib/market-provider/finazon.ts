import { equityClock, equityCloseMinute, isRegularBar, previousEquitySession } from "./equity-sessions"
import { teslaAggregateNeedsPatch, teslaFirstTradingDay, teslaPatchParams, teslaReaggregate, teslaSplitDay } from "./tesla-history"
import { MarketAcquisition, MarketUnavailable, type Acquired, type Endpoint, type HistoryDemand } from "./acquisition"
import { equitySymbol, epoch, numeric, positive, type BarAdjustment, type BarTimeframe,
    type EquityMarketData, type MarketBar, type MarketListing, type MarketObservation } from "./contracts"

const base = "https://api.finazon.io/v2.1/finazon/us_stocks_essential/"
const intervals: Record<BarTimeframe, string> = {
    "1Min": "1m", "5Min": "5m", "15Min": "15m", "30Min": "30m", "1Hour": "1h", "1Day": "1d", "1Week": "1w", "1Month": "1mo",
}
const day = 86400_000
const catalogPageSize = 1000
type Row = Record<string, unknown>

// Finazon confirms the dot spelling for this class share. Keep every
// other spelling unchanged unless there is provider evidence for an alias.
export function finazonTicker(ticker: string): string {
    return ticker === "BRK-B" ? "BRK.B" : ticker
}

function object(value: unknown): Row {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : {}
}

function nonnegative(value: unknown) {
    const n = numeric(value)
    return n !== null && n >= 0 ? n : null
}

export function finazonObservation(value: unknown, now = Date.now()): MarketObservation | null {
    const snapshot = object(value)
    const trade = object(snapshot.lt)
    const price = positive(trade.p)
    const observedAt = epoch(trade.tm, "milliseconds", now)
    if (price === null || observedAt === null) return null
    const daily = object(snapshot["1d"])
    const prior = object(snapshot.p1d)
    const year = object(snapshot["52w"])
    return { price, observedAt, previousClose: positive(prior.c), open: positive(daily.o),
        high: positive(daily.h), low: positive(daily.l), volume: nonnegative(daily.v),
        high52: positive(year.h), low52: positive(year.l) }
}

export function finazonBars(value: unknown, now = Date.now()): MarketBar[] {
    const data = object(value).data
    if (!Array.isArray(data)) throw new MarketUnavailable("upstream")
    const bars = new Map<string, MarketBar>()
    for (const candidate of data) {
        const { t, o, h, l, c, v } = object(candidate)
        const at = epoch(t, "seconds", now)
        const open = positive(o), high = positive(h), low = positive(l), close = positive(c), volume = nonnegative(v)
        if (at === null || open === null || high === null || low === null || close === null || volume === null
            || high < Math.max(open, low, close) || low > Math.min(open, close)) continue
        bars.set(at, { t: at, o: open, h: high, l: low, c: close, v: volume })
    }
    if (data.length && !bars.size) throw new MarketUnavailable("upstream")
    return [...bars.values()].sort((a, b) => a.t.localeCompare(b.t))
}

export function finazonListings(value: unknown): MarketListing[] {
    const data = object(value).data
    if (!Array.isArray(data)) throw new MarketUnavailable("upstream")
    return data.flatMap(candidate => {
        const record = object(candidate)
        const symbol = typeof record.ticker === "string" && equitySymbol(record.ticker)
        if (!symbol || record.currency !== "USD" || typeof record.security !== "string"
            || typeof record.mic !== "string" || typeof record.asset_type !== "string") return []
        return [{ symbol, name: record.security, exchange: record.mic.toUpperCase(), assetType: record.asset_type }]
    })
}

const nyClock = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})
export function finazonQuoteTTL(now: number): number {
    const parts = Object.fromEntries(nyClock.formatToParts(now).map(({ type, value }) => [type, value]))
    const minutes = Number(parts.hour) * 60 + Number(parts.minute)
    return parts.weekday !== "Sat" && parts.weekday !== "Sun" && minutes >= 240 && minutes < 1200 ? 60 : 600
}

export const displayPriceRetention = 6 * 60 * 60
export const displayHistoryRetention = 48 * 60 * 60
export type DisplayPriceReading = { price: number; fetchedAt: number; expiresAt: number; retryAt?: number }

export type HistoryReading = {
    series: MarketBar[]; fetchedAt: number; expiresAt: number; retryAt?: number
    resolution?: "monthly" | "daily" | "intraday"
    earliestPrecision?: "day" | "month"
    rowLimited?: boolean
}

export type QuoteReading = {
    observation: MarketObservation
    basis: "snapshot" | "regular-close" | "chart-close"
    fetchedAt: number
    expiresAt: number
}

const nySessionFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit" })
function sessionDay(time: number) { return nySessionFormatter.format(time) }
function nyMinute(time: number): number {
    const parts = Object.fromEntries(nyClock.formatToParts(time).map(({ type, value }) => [type, value]))
    return Number(parts.hour) * 60 + Number(parts.minute)
}

function minuteParams(ticker: string) {
    return { ticker: finazonTicker(ticker), interval: "1m", order: "desc", prepost: "false", adjust: "splits", page: "0", page_size: "1000" }
}

function chartParams(ticker: string, adjustment: BarAdjustment) {
    return { ticker: finazonTicker(ticker), interval: "5m", order: "desc", prepost: "true",
        adjust: adjustment === "all" ? "all" : "splits", page_size: "1000", page: "0" }
}

function intradayObservation(value: unknown, now: number, barMinutes: number): MarketObservation | null {
    const bars = finazonBars(value, now).filter(bar => isRegularBar(Date.parse(bar.t), barMinutes, now))
    const last = bars[bars.length - 1]
    if (!last) return null
    const lastTime = Date.parse(last.t)
    const day = sessionDay(lastTime)
    // Do not guess an early-close or an illiquid session's closing trade.
    const earlier = bars.filter(bar => sessionDay(Date.parse(bar.t)) !== day)
    const prior = earlier[earlier.length - 1]
    const previousClose = prior && sessionDay(Date.parse(prior.t)) === previousEquitySession(day)
        && equityClock(Date.parse(prior.t)).minute + barMinutes === equityCloseMinute(sessionDay(Date.parse(prior.t))) ? prior.c : null
    const session = bars.filter(bar => sessionDay(Date.parse(bar.t)) === day)
    const complete = session.length > 0 && nyMinute(Date.parse(session[0].t)) === 570
        && session.every((bar, index) => Date.parse(bar.t) === Date.parse(session[0].t) + index * barMinutes * 60_000)
    return { price: last.c, observedAt: new Date(lastTime + barMinutes * 60_000).toISOString(), previousClose,
        open: complete ? session[0].o : null, high: complete ? Math.max(...session.map(bar => bar.h)) : null,
        low: complete ? Math.min(...session.map(bar => bar.l)) : null,
        volume: complete ? session.reduce((total, bar) => total + bar.v, 0) : null, high52: null, low52: null }
}

export function minuteObservation(value: unknown, now = Date.now()): MarketObservation | null {
    return intradayObservation(value, now, 1)
}

function weekBars(bars: MarketBar[]): MarketBar[] {
    const days = [...new Set(bars.map(bar => sessionDay(Date.parse(bar.t))))].slice(-5)
    const buckets = new Map<number, MarketBar>()
    for (const bar of bars) {
        const time = Date.parse(bar.t)
        if (sessionDay(time) < days[0]) continue
        const bucket = Math.floor(time / 1_800_000) * 1_800_000
        const current = buckets.get(bucket)
        buckets.set(bucket, current
            ? { ...current, h: Math.max(current.h, bar.h), l: Math.min(current.l, bar.l), c: bar.c, v: current.v + bar.v }
            : { ...bar, t: new Date(bucket).toISOString() })
    }
    return [...buckets.values()]
}

export function preferredReading(snapshot: QuoteReading | null, minute: QuoteReading | null, now: number): QuoteReading | null {
    if (!snapshot || !minute) return snapshot ?? minute
    if (snapshot.expiresAt > now / 1000) return snapshot
    return Date.parse(minute.observation.observedAt) > Date.parse(snapshot.observation.observedAt) ? minute : snapshot
}

export class FinazonMarket implements EquityMarketData {
    constructor(private readonly acquisition = new MarketAcquisition(), private readonly request = fetch,
        private readonly env: Readonly<Record<string, string | undefined>> = process.env, private readonly clock = Date.now) {}

    get configured(): boolean { return !!this.env.FINAZON_API_KEY?.trim() }

    private async get(endpoint: Endpoint, parameters: Record<string, string>, ttl: number): Promise<unknown> {
        return (await this.acquire(endpoint, parameters, ttl)).data
    }

    private async acquire(endpoint: Endpoint, parameters: Record<string, string>, ttl: number,
        demand: HistoryDemand = "interactive"): Promise<Acquired> {
        const key = this.env.FINAZON_API_KEY?.trim()
        if (!key) throw new MarketUnavailable("configuration")
        const params = new URLSearchParams(parameters)
        return this.acquisition.getAcquired(endpoint, params, ttl, async () => {
            let response: Response
            try {
                response = await this.request(base + endpoint + "?" + params, {
                    headers: { Authorization: "apikey " + key, Accept: "application/json" },
                    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6500),
                })
            } catch { throw new MarketUnavailable("upstream") }
            if (!response.ok) {
                console.warn(`[market] Upstream ${endpoint} returned HTTP ${response.status}.`)
                if (response.status === 429) {
                    const retry = response.headers.get("retry-after")
                    const seconds = retry === null ? 60 : Number(retry)
                    const dateSeconds = retry === null ? 60 : (Date.parse(retry) - this.clock()) / 1000
                    const delay = Number.isFinite(seconds) ? seconds : Number.isFinite(dateSeconds) ? dateSeconds : 60
                    throw new MarketUnavailable("capacity", Math.max(60, Math.min(900, Math.ceil(delay))))
                }
                throw new MarketUnavailable("upstream")
            }
            const data: unknown = await response.json().catch(() => { throw new MarketUnavailable("upstream") })
            if (!data || typeof data !== "object") throw new MarketUnavailable("upstream")
            return { value: { data }, negative: Array.isArray(object(data).data) && (object(data).data as unknown[]).length === 0 }
        }, demand)
    }

    async observation(raw: string): Promise<MarketObservation | null> {
        const ticker = equitySymbol(raw)
        return ticker ? (await this.snapshot(ticker))?.observation ?? null : null
    }

    async snapshot(ticker: string): Promise<QuoteReading | null> {
        const value = await this.acquire("ticker_snapshot", { ticker: finazonTicker(ticker) }, finazonQuoteTTL(this.clock()))
        return this.parseReading(value, "snapshot")
    }

    async minuteClose(ticker: string): Promise<QuoteReading | null> {
        const value = await this.acquire("time_series", minuteParams(ticker), Math.max(300, finazonQuoteTTL(this.clock())), "supporting")
        return this.parseReading(value, "regular-close")
    }

    async cachedReadings(tickers: string[]): Promise<(QuoteReading | null)[]> {
        if (!this.configured) throw new MarketUnavailable("configuration")
        const [snapshots, minutes] = await Promise.all([
            this.acquisition.read("ticker_snapshot", tickers.map(ticker => new URLSearchParams({ ticker: finazonTicker(ticker) }))),
            this.acquisition.read("time_series", tickers.map(ticker => new URLSearchParams(minuteParams(ticker)))),
        ])
        return snapshots.map((snapshot, index) => preferredReading(
            this.parseReading(snapshot, "snapshot"), this.parseReading(minutes[index], "regular-close"), this.clock()))
    }

    async cachedChartQuotes(tickers: string[]): Promise<(QuoteReading | null)[]> {
        if (!this.configured) throw new MarketUnavailable("configuration")
        const now = this.clock()
        const values = await this.acquisition.read("time_series", tickers.map(ticker =>
            new URLSearchParams(chartParams(ticker, "split"))))
        return values.map(value => this.parseReading(value, "chart-close"))
    }

    private parseDisplayPrice(value: Acquired | null): DisplayPriceReading | null {
        const price = positive(object(value?.data).p)
        const now = this.clock() / 1000
        if (price === null || !value?.fetchedAt || !value.expiresAt
            || value.fetchedAt > now + 5 || value.expiresAt <= value.fetchedAt
            || value.fetchedAt + displayPriceRetention <= now) return null
        return { price, fetchedAt: value.fetchedAt, expiresAt: value.expiresAt, retryAt: value.retryAt }
    }

    async displayPrice(ticker: string): Promise<DisplayPriceReading | null> {
        // Watchlist and category prices are informational. A longer shared
        // window absorbs navigation bursts without extending valuation quotes.
        return this.parseDisplayPrice(await this.acquire("price", { ticker: finazonTicker(ticker) }, 1800))
    }

    async cachedDisplayPrices(tickers: string[]): Promise<(DisplayPriceReading | null)[]> {
        if (!this.configured) throw new MarketUnavailable("configuration")
        const values = await this.acquisition.read("price", tickers.map(ticker => new URLSearchParams({ ticker: finazonTicker(ticker) })))
        return values.map(value => this.parseDisplayPrice(value))
    }

    private parseReading(value: Acquired | null, basis: QuoteReading["basis"]): QuoteReading | null {
        if (!value) return null
        const now = this.clock()
        try {
            const observation = basis === "snapshot" ? finazonObservation(value.data, now)
                : intradayObservation(value.data, now, basis === "chart-close" ? 5 : 1)
            return observation ? { observation, basis, fetchedAt: value.fetchedAt ?? 0, expiresAt: value.expiresAt ?? 0 } : null
        } catch (error) {
            if (!(error instanceof MarketUnavailable)) throw error
            return null
        }
    }

    async catalogPage(page: number): Promise<MarketListing[]> {
        return (await this.catalogPageCounted(page)).listings
    }

    /** One catalog page plus the provider's raw row count: a short raw page is the end of the catalog. */
    async catalogPageCounted(page: number): Promise<{ listings: MarketListing[]; rawCount: number; pageSize: number }> {
        if (!Number.isSafeInteger(page) || page < 0 || page > 63) throw new MarketUnavailable("unsupported")
        const value = await this.get("tickers", { page: String(page), page_size: String(catalogPageSize) }, 86400)
        const data = object(value).data
        if (!Array.isArray(data) || data.length > catalogPageSize) throw new MarketUnavailable("upstream")
        return { listings: finazonListings(value), rawCount: data.length, pageSize: catalogPageSize }
    }

    /**
     * One date-pinned split-adjusted daily request spanning the prior session
     * through the target session. The window holds one row per calendar day,
     * enough for the non-session rows (Finazon also returns Saturdays) that
     * may sit between them. Supporting demand on the shared time_series quota.
     */
    async dailyPair(raw: string, prior: string, target: string): Promise<Acquired> {
        const ticker = equitySymbol(raw)
        const from = Date.parse(prior + "T00:00:00Z"), to = Date.parse(target + "T00:00:00Z")
        if (!ticker || !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 14 * day)
            throw new MarketUnavailable("unsupported")
        return this.acquire("time_series", {
            ticker: finazonTicker(ticker), interval: "1d", order: "asc", prepost: "false", adjust: "splits",
            start_at: String(from / 1000), end_at: String((to + day) / 1000 - 1),
            page: "0", page_size: String((to - from) / day + 1),
        }, 86400, "supporting")
    }

    private historyParams(ticker: string, timeframe: BarTimeframe, from: number, rows: number,
        adjustment: BarAdjustment, page: number) {
        return { ticker: finazonTicker(ticker), interval: intervals[timeframe], start_at: String(Math.floor(from / day) * 86400),
            order: "asc", prepost: String(timeframe !== "1Day" && timeframe !== "1Week"),
            adjust: adjustment === "all" ? "all" : "splits", page_size: String(rows), page: String(page) }
    }

    // Daily consumers share 400 bars. Default 1D and 1W share the same
    // recent 5-minute bars, with 1W bucketed to 30 minutes at response time.
    private canonicalHistory(ticker: string, timeframe: BarTimeframe, start: number, adjustment: BarAdjustment, sharedWeek: boolean) {
        if (timeframe === "1Month") return {
            ticker: finazonTicker(ticker), interval: "1mo", order: "desc", prepost: "false",
            adjust: adjustment === "all" ? "all" : "splits", page_size: "1000", page: "0",
        }
        if (sharedWeek || (timeframe === "5Min" && this.clock() - start <= 7.01 * day)) return chartParams(ticker, adjustment)
        const age = this.clock() - start
        if (timeframe === "1Week" && age >= 5 * 365 * day && age < 1840 * day) {
            return { ticker: finazonTicker(ticker), interval: "1w", order: "desc", prepost: "false",
                adjust: adjustment === "all" ? "all" : "splits", page_size: "300", page: "0" }
        }
        if (timeframe !== "1Day" || this.clock() - start > 371 * day) return null
        return { ticker: finazonTicker(ticker), interval: "1d", order: "desc", prepost: "false",
            adjust: adjustment === "all" ? "all" : "splits", page_size: "400", page: "0" }
    }

    private historyTTL(timeframe: BarTimeframe) {
        const active = finazonQuoteTTL(this.clock()) === 60
        if (timeframe === "1Week" || timeframe === "1Month") return 21600
        if (timeframe === "1Day") return active ? 1800 : 21600
        return active ? 300 : 1800
    }

    private historySeries(value: unknown, now: number, from: number, rows: number, timeframe: BarTimeframe, canonical: boolean) {
        const bars = finazonBars(value, now)
        const series = canonical && timeframe === "30Min" ? weekBars(bars) : bars
        return series.filter(bar => Date.parse(bar.t) >= from).slice(-rows)
    }

    private async enrichHistory(ticker: string, timeframe: BarTimeframe, adjustment: BarAdjustment,
        reading: HistoryReading, now: number, lookup: (params: Record<string, string>, ttl: number) => Promise<Acquired | null>,
        rawCount: number): Promise<HistoryReading | null> {
        let { series, fetchedAt, expiresAt, retryAt } = reading
        const read = async (params: Record<string, string>, ttl: number) => {
            const value = await lookup(params, ttl)
            if (!value?.fetchedAt || !value.expiresAt || value.expiresAt <= value.fetchedAt) return null
            return { bars: finazonBars(value.data, now), fetchedAt: value.fetchedAt, expiresAt: value.expiresAt, retryAt: value.retryAt }
        }
        function addEvidence(value: { fetchedAt: number; expiresAt: number; retryAt?: number }) {
            fetchedAt = Math.min(fetchedAt, value.fetchedAt)
            expiresAt = Math.min(expiresAt, value.expiresAt)
            if (value.retryAt) retryAt = Math.min(retryAt ?? value.retryAt, value.retryAt)
        }
        const monthly = timeframe === "1Month"
        if (ticker === "TSLA" && adjustment === "split") {
            if (timeframe === "1Day") series = series.map(teslaSplitDay)
            if ((timeframe === "1Week" || monthly) && series.some(bar => teslaAggregateNeedsPatch(bar, monthly))) {
                const daily = await read(teslaPatchParams, 129600)
                if (!daily) return null
                const repaired = teslaReaggregate(series, daily.bars, monthly)
                if (!repaired) throw new MarketUnavailable("upstream")
                series = repaired
                addEvidence(daily)
            }
        }
        if (!monthly || !series.length) return { series, fetchedAt, expiresAt, retryAt }
        const first = series[0]
        const firstTime = Date.parse(first.t)
        const adjusted = adjustment === "all" ? "all" : "splits"
        if (now - firstTime <= 370 * day) {
            const params = this.canonicalHistory(ticker, "1Day", now - 370 * day, adjustment, false)!
            const daily = await read(params, this.historyTTL("1Day"))
            if (!daily) return null
            if (daily.bars.length >= 4) {
                addEvidence(daily)
                return { series: daily.bars, fetchedAt, expiresAt, retryAt, resolution: "daily", earliestPrecision: "day" }
            }
            if (now - firstTime <= 45 * day && daily.bars.length < 4) {
                const recent = await read(chartParams(ticker, adjustment), this.historyTTL("5Min"))
                if (!recent) return null
                const regular = recent.bars.filter(bar => isRegularBar(Date.parse(bar.t), 5, now))
                if (regular.length >= 2 && (!daily.bars.length || Date.parse(regular[0].t) <= Date.parse(daily.bars[0].t) + day)) {
                    addEvidence(recent)
                    return { series: regular, fetchedAt, expiresAt, retryAt, resolution: "intraday", earliestPrecision: "day" }
                }
            }
            if (daily.bars.length >= 2) {
                addEvidence(daily)
                return { series: daily.bars, fetchedAt, expiresAt, retryAt, resolution: "daily", earliestPrecision: "day" }
            }
            return { series, fetchedAt, expiresAt, retryAt, resolution: "monthly", earliestPrecision: "month" }
        }
        // The opening timestamp of a monthly aggregate can precede the first trade.
        const month = sessionDay(firstTime).slice(0, 7)
        const monthStart = new Date(month + "-01T00:00:00Z")
        const monthEnd = new Date(monthStart)
        monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)
        const opening = await read({
            ticker: finazonTicker(ticker), interval: "1d", order: "asc", prepost: "false",
            page: "0", page_size: "31", adjust: adjusted,
            start_at: String(monthStart.getTime() / 1000), end_at: String((monthEnd.getTime() + 6 * 3600000) / 1000),
        }, 129600)
        if (!opening) return null
        const initial = opening.bars.filter(bar => {
            const session = sessionDay(Date.parse(bar.t))
            return session.startsWith(month) && (ticker !== "TSLA" || session >= teslaFirstTradingDay)
        }).map(bar => ticker === "TSLA" && adjustment === "split" ? teslaSplitDay(bar) : bar)
        if (initial.length) {
            addEvidence(opening)
            const firstBars = initial.length > 1 ? [initial[0], initial[initial.length - 1]] : initial
            series = [...firstBars, ...series.slice(1)]
        }
        return { series, fetchedAt, expiresAt, retryAt, resolution: "monthly",
            earliestPrecision: initial.length ? "day" : "month", rowLimited: rawCount >= 1000 }
    }

    async cachedDaily(tickers: string[], start: Date, rows: number): Promise<(MarketBar[] | null)[]> {
        const now = this.clock() / 1000
        return (await this.cachedHistory(tickers, "1Day", start, rows, "split")).map(reading =>
            reading && reading.expiresAt > now ? reading.series : null)
    }

    async cachedHistory(tickers: string[], timeframe: BarTimeframe, start: Date, rows: number,
        adjustment: BarAdjustment, sharedWeek = false): Promise<(HistoryReading | null)[]> {
        if (!this.configured) throw new MarketUnavailable("configuration")
        const from = start.getTime()
        const canonical = tickers.map(ticker => this.canonicalHistory(ticker, timeframe, from, adjustment, sharedWeek))
        if (rows > 1000 && !canonical.every(Boolean)) return tickers.map(() => null)
        const entries = await this.acquisition.read("time_series", tickers.map((ticker, index) =>
            new URLSearchParams(canonical[index] ?? this.historyParams(ticker, timeframe, from, rows, adjustment, 0))))
        const now = this.clock()
        return Promise.all(entries.map(async (entry, index) => {
            if (!entry?.fetchedAt || !entry.expiresAt || entry.expiresAt <= entry.fetchedAt) return null
            try {
                const reading = { series: this.historySeries(entry.data, now, from, rows, timeframe, !!canonical[index]),
                    fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt }
                return await this.enrichHistory(tickers[index], timeframe, adjustment, reading, now,
                    async params => (await this.acquisition.read("time_series", [new URLSearchParams(params)]))[0] ?? null,
                    (object(entry.data).data as unknown[]).length)
            } catch (error) {
                if (!(error instanceof MarketUnavailable)) throw error
                return null
            }
        }))
    }

    async candles(raw: string, timeframe: BarTimeframe, start: Date, rows: number, adjustment: BarAdjustment) {
        return (await this.history(raw, timeframe, start, rows, adjustment)).series
    }

    async history(raw: string, timeframe: BarTimeframe, start: Date, rows: number,
        adjustment: BarAdjustment, demand: HistoryDemand = "interactive", sharedWeek = false): Promise<HistoryReading> {
        const ticker = equitySymbol(raw)
        const from = start.getTime(), now = this.clock()
        if (!ticker || !Object.hasOwn(intervals, timeframe) || (adjustment !== "all" && adjustment !== "split")
            || !Number.isFinite(from) || from > now || (timeframe !== "1Month" && from < now - 20 * 366 * day)
            || !Number.isSafeInteger(rows) || rows < 1 || rows > 10_000) throw new MarketUnavailable("unsupported")
        // Round the upstream window down to a whole UTC day. Apply the exact
        // caller cutoff locally and preserve the oldest acquisition in a paged result.
        const canonical = this.canonicalHistory(ticker, timeframe, from, adjustment, sharedWeek)
        if (canonical) {
            const value = await this.acquire("time_series", canonical, this.historyTTL(timeframe), demand)
            const reading = { series: this.historySeries(value.data, now, from, rows, timeframe, true),
                fetchedAt: value.fetchedAt ?? 0, expiresAt: value.expiresAt ?? 0, retryAt: value.retryAt }
            const enriched = await this.enrichHistory(ticker, timeframe, adjustment, reading, now,
                (params, ttl) => this.acquire("time_series", params, ttl, demand), (object(value.data).data as unknown[]).length)
            if (!enriched) throw new MarketUnavailable("upstream")
            return enriched
        }
        const pageSize = Math.min(rows, 1000)
        const all: MarketBar[] = []
        let fetchedAt = Infinity, expiresAt = Infinity
        for (let page = 0; page < Math.ceil(rows / pageSize); page++) {
            const params = this.historyParams(ticker, timeframe, from, pageSize, adjustment, page)
            const value = await this.acquire("time_series", params, this.historyTTL(timeframe), demand)
            const bars = finazonBars(value.data, now)
            all.push(...bars)
            fetchedAt = Math.min(fetchedAt, value.fetchedAt ?? 0)
            expiresAt = Math.min(expiresAt, value.expiresAt ?? 0)
            if ((object(value.data).data as unknown[]).length < pageSize) break
        }
        const series = [...new Map(all.filter(bar => Date.parse(bar.t) >= from).map(bar => [bar.t, bar])).values()].slice(0, rows)
        const enriched = await this.enrichHistory(ticker, timeframe, adjustment, { series, fetchedAt, expiresAt }, now,
            (params, ttl) => this.acquire("time_series", params, ttl, demand), series.length)
        if (!enriched) throw new MarketUnavailable("upstream")
        return enriched
    }

    async listing(raw: string): Promise<MarketListing | null> {
        const ticker = equitySymbol(raw)
        if (!ticker) return null
        const canonical = finazonTicker(ticker)
        const rows = finazonListings(await this.get("tickers", { ticker: canonical, page: "0", page_size: "100" }, 86400))
        const exact = rows.filter(row => row.symbol === canonical)
        return exact.length === 1 ? exact[0] : null
    }
}
