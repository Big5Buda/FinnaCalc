import { easternInstant, equityCalendarCovers, equityClock, equityCloseMinute, previousEquitySession } from "./equity-sessions"

export type Feed = "iex" | "sip" | "delayed_sip"
type Bar = { t?: string; c?: number; v?: number }
type Snapshot = { latestTrade?: { t?: string; p?: number }; dailyBar?: Bar }

/** An iShares holdings constituent with optional verified SEC fundamentals. */
export type ScreenerReference = {
    symbol: string
    fund: "IWB" | "IWM"
    fundRank: number
    sharesOutstanding: number | null
    sharesAsOf: string | null
    referencePriceUsd: number
    epsTtmUsd: number | null
    fundamentalsDay?: string
    fundamentalsSession?: string
    fundamentalsRetryAfter?: number
    capInitialized?: boolean
}

type Session = { day: string; open: number; close: number }
export type History = { priorClose: number | null; close1m: number | null; close6m: number | null;
    averageVolume1m: number | null; averageVolume6m: number | null; completedBar?: Bar; week?: WeeklyBar }

type WeeklyBar = { price: number; volume: number; changePct: number }

const positive = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0
const dateOfBar = (bar: Bar) => (bar.t && Number.isFinite(Date.parse(bar.t))) ? equityClock(Date.parse(bar.t)).day : ""
const compareSymbol = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

export function screenerSession(now: number): Session | null {
    const { day, minute } = equityClock(now)
    if (!equityCalendarCovers(day)) return null
    const closeMinute = equityCloseMinute(day)
    if (closeMinute === null || minute < 570 || minute >= closeMinute) return null
    const open = easternInstant(day, 570)
    const close = easternInstant(day, closeMinute)
    return open === null || close === null ? null : { day, open, close }
}

/** Repair a legacy SEC value before cohort validation, preserving its ticker and fund rank. */
export function recoverScreenerShareCount(row: ScreenerReference): ScreenerReference {
    if (row.sharesOutstanding === null && row.sharesAsOf === null) return row
    if (positive(row.sharesOutstanding) && Number.isSafeInteger(row.sharesOutstanding)
        && row.sharesAsOf !== null && /^\d{4}-\d{2}-\d{2}$/.test(row.sharesAsOf)) return row
    return { ...row, sharesOutstanding: null, sharesAsOf: null, capInitialized: false, fundamentalsDay: undefined, fundamentalsSession: undefined }
}

export function latestCompletedScreenerSession(now: number): Session | null {
    const { day, minute } = equityClock(now)
    if (!equityCalendarCovers(day)) return null
    const todayClose = equityCloseMinute(day)
    const completed = todayClose !== null && minute >= todayClose ? day : previousEquitySession(day)
    if (!completed || !equityCalendarCovers(completed)) return null
    const closeMinute = equityCloseMinute(completed)
    const open = easternInstant(completed, 570)
    const close = closeMinute === null ? null : easternInstant(completed, closeMinute)
    return open === null || close === null ? null : { day: completed, open, close }
}

/** Process each completed session after the close or during its overnight retry window. */
export function screenerFundamentalsSession(now: number): string | null {
    const session = latestCompletedScreenerSession(now)
    if (!session) return null
    const { day, minute } = equityClock(now)
    if (session.day === day) return day
    const yesterday = new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10)
    return session.day === yesterday && minute < 9 * 60 ? session.day : null
}

export function screenerCohort(references: ScreenerReference[]) {
    const symbols = new Set<string>()
    const slots = new Set<string>()
    for (const row of references) {
        const slot = row.fund + ":" + row.fundRank
        const hasShares = row.sharesOutstanding !== null && row.sharesAsOf !== null
            && Number.isSafeInteger(row.sharesOutstanding) && positive(row.sharesOutstanding)
            && /^\d{4}-\d{2}-\d{2}$/.test(row.sharesAsOf)
        if (!/^[A-Z][A-Z0-9]{0,7}(?:[.-][A-Z0-9]{1,3})?$/.test(row.symbol) || symbols.has(row.symbol)
            || (row.fund !== "IWB" && row.fund !== "IWM") || slots.has(slot)
            || !Number.isInteger(row.fundRank) || row.fundRank < 1 || row.fundRank > 1000
            || !positive(row.referencePriceUsd)
            || (!hasShares && (row.sharesOutstanding !== null || row.sharesAsOf !== null))
            || (row.epsTtmUsd !== null && !Number.isFinite(row.epsTtmUsd))) {
            throw new Error("Invalid or duplicate Russell ETF reference")
        }
        symbols.add(row.symbol)
        slots.add(slot)
    }
    if (slots.size !== 2000) throw new Error("Expected exactly 1,000 IWB and 1,000 IWM stocks")
    return [...references].sort((a, b) => compareSymbol(a.fund, b.fund) || a.fundRank - b.fundRank)
}

function monthsBefore(day: string, months: number) {
    const date = new Date(day + "T12:00:00Z")
    const dayOfMonth = date.getUTCDate()
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() - months)
    const endOfMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
    date.setUTCDate(Math.min(dayOfMonth, endOfMonth))
    return date.toISOString().slice(0, 10)
}

export function screenerHistory(day: string, bars: readonly Bar[]): History {
    // Use completed, split-adjusted daily bars. Require a nearby anchor rather
    // than reporting a return from an earlier, unrelated trading session.
    const prior = bars.map(bar => ({ day: dateOfBar(bar), bar }))
        .filter(row => row.day !== "" && row.day < day && positive(row.bar.c))
        .sort((a, b) => compareSymbol(a.day, b.day))
    function atOrBefore(cutoff: string) {
        const earliest = new Date(Date.parse(cutoff) - 7 * 86400_000).toISOString().slice(0, 10)
        return prior.findLast(row => row.day <= cutoff && row.day >= earliest)?.bar.c ?? null
    }
    function averageSince(cutoff: string) {
        if (atOrBefore(cutoff) === null) return null
        const volumes = prior.filter(row => row.day >= cutoff).map(row => row.bar.v)
        if (!volumes.length || !volumes.every(volume => Number.isSafeInteger(volume) && volume! >= 0)) return null
        return volumes.reduce<number>((sum, volume) => sum + volume!, 0) / volumes.length
    }
    const month = monthsBefore(day, 1)
    const sixMonths = monthsBefore(day, 6)
    const priorSession = previousEquitySession(day)
    const priorClose = prior.findLast(row => row.day === priorSession)?.bar.c ?? null
    return { priorClose, close1m: atOrBefore(month), close6m: atOrBefore(sixMonths),
        averageVolume1m: averageSince(month), averageVolume6m: averageSince(sixMonths) }
}

function weekStart(day: string) {
    const date = new Date(day + "T12:00:00Z")
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
    return date.toISOString().slice(0, 10)
}

export function isCompletedScreenerWeek(day: string, now: number) {
    const current = equityClock(now).day
    const weekday = new Date(current + "T12:00:00Z").getUTCDay()
    return weekStart(day) < weekStart(current) || weekday === 6 || weekday === 0
}

export function screenerWeek(day: string, bars: readonly Bar[]): WeeklyBar | undefined {
    const monday = weekStart(day)
    const start = previousEquitySession(monday)
    if (!start) return undefined
    const byDay = new Map(bars.map(bar => [dateOfBar(bar), bar]))
    const close = byDay.get(day)?.c
    const previousClose = byDay.get(start)?.c
    if (!positive(close) || !positive(previousClose)) return undefined
    let volume = 0
    for (let date = day; date >= monday;) {
        const shares = byDay.get(date)?.v
        if (typeof shares !== "number" || !Number.isSafeInteger(shares) || shares < 0) return undefined
        volume += shares
        const previous = previousEquitySession(date)
        if (!previous) return undefined
        date = previous
    }
    const changePct = (close / previousClose - 1) * 100
    if (!Number.isSafeInteger(volume) || !Number.isFinite(changePct)) return undefined
    return { price: close, volume, changePct }
}

export type MoverRow = { symbol: string; price_usd: number | null; volume: number | null; session_change_pct: number | null }

export function rankScreenerMovers<T extends MoverRow>(rows: T[]) {
    const bySymbol = (a: T, b: T) => a.symbol.localeCompare(b.symbol)
    const priced = rows.filter(row => positive(row.price_usd) && row.price_usd >= 0.00005)
    const mostActive = priced.filter(row => (row.volume ?? 0) > 0)
        .sort((a, b) => b.volume! - a.volume! || bySymbol(a, b)).slice(0, 3)
    const gainers = priced.filter(row => (row.session_change_pct ?? 0) > 0)
        .sort((a, b) => b.session_change_pct! - a.session_change_pct! || bySymbol(a, b)).slice(0, 3)
    const losers = priced.filter(row => (row.session_change_pct ?? 0) < 0)
        .sort((a, b) => a.session_change_pct! - b.session_change_pct! || bySymbol(a, b)).slice(0, 3)
    return { mostActive, gainers, losers }
}

export function screenerRow(reference: ScreenerReference, snapshot: Snapshot | undefined,
    history: History | undefined, session: Session, receivedAt: number, completed = false) {
    const trade = snapshot?.latestTrade
    const bar = completed ? history?.completedBar : snapshot?.dailyBar
    const tradeAt = completed && bar?.t ? Date.parse(bar.t) : trade?.t ? Date.parse(trade.t) : NaN
    const price = completed
        ? bar && dateOfBar(bar) === session.day && positive(bar.c) ? bar.c : null
        : tradeAt >= session.open && tradeAt < session.close && tradeAt <= receivedAt && positive(trade?.p) ? trade.p : null
    // Alpaca daily bar volume is feed trading-day volume. The historical
    // averages use daily bars from the same feed, with the same volume basis.
    const volume = bar && dateOfBar(bar) === session.day && Number.isSafeInteger(bar.v) && bar.v! >= 0 ? bar.v! : null
    const change = (previous: number | null | undefined) =>
        price !== null && positive(previous) ? (price / previous - 1) * 100 : null
    const relativeVolume = (average: number | null | undefined) =>
        volume !== null && positive(average) ? volume / average : null
    return {
        symbol: reference.symbol, fund: reference.fund, fund_rank: reference.fundRank,
        market_cap_usd: reference.sharesOutstanding === null ? null : reference.referencePriceUsd * reference.sharesOutstanding,
        shares_as_of: reference.sharesAsOf,
        market_cap_uses_live_price: false,
        price_usd: price, trade_at: price === null ? null : new Date(tradeAt).toISOString(), volume,
        session_change_pct: change(history?.priorClose),
        change_pct_1m: change(history?.close1m), change_pct_6m: change(history?.close6m),
        relative_volume_1m: relativeVolume(history?.averageVolume1m),
        relative_volume_6m: relativeVolume(history?.averageVolume6m),
        eps_ttm_usd: reference.epsTtmUsd,
        pe_ttm: price !== null && positive(reference.epsTtmUsd) ? price / reference.epsTtmUsd : null,
    }
}

/** Deliberately limited to Alpaca's read-only market-data host. */
export function alpacaScreenerData(
    options: { key: string; secret: string; feed: Feed; deadline: number },
    fetcher = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
    let nextRequest = 0
    async function get(path: "/v2/stocks/snapshots" | "/v2/stocks/bars", params: Record<string, string>) {
        const url = new URL(path, "https://data.alpaca.markets")
        url.search = new URLSearchParams({ ...params, feed: options.feed }).toString()

        for (let attempt = 0; attempt < 4; attempt++) {
            const delay = Math.max(0, nextRequest - now())
            if (now() + delay >= options.deadline) throw new Error("Screener run window ended")
            if (delay) await sleep(delay)
            const timeout = Math.min(10_000, options.deadline - now())
            if (timeout <= 0) throw new Error("Screener run window ended")
            // Reserve headroom below Alpaca Basic's 200 requests/minute.
            nextRequest = now() + 350
            const response = await fetcher(url, {
                redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeout),
                headers: { "APCA-API-KEY-ID": options.key, "APCA-API-SECRET-KEY": options.secret },
            })
            const retryAfter = response.headers.get("retry-after")
            const retryAt = retryAfter && /^\d+$/.test(retryAfter)
                ? now() + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? "")
            const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000
            if (response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0") {
                nextRequest = Math.max(nextRequest, Number.isFinite(retryAt) ? retryAt : 0,
                    Number.isFinite(resetAt) ? resetAt + 250 : 0, now() + 1000 * 2 ** attempt)
            }
            if (response.status === 429 && attempt < 3) {
                await response.body?.cancel()
                continue
            }
            if (!response.ok) throw new Error(`Alpaca market data returned HTTP ${response.status}`)
            return response.json()
        }
        throw new Error("Alpaca rate limit prevented the refresh")
    }
    return {
        async snapshots(symbols: string[]) {
            const data = await get("/v2/stocks/snapshots", { symbols: symbols.join(",") })
            if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Alpaca snapshots")
            return data as Record<string, Snapshot>
        },
        async history(symbols: string[], session: Session, completed = false) {
            const bars: Record<string, Bar[]> = Object.create(null)
            const start = new Date(Date.parse(monthsBefore(session.day, 6)) - 7 * 86400_000).toISOString()
            const end = new Date(completed ? session.close : Date.parse(session.day + "T00:00:00Z")).toISOString()
            let pageToken: string | null = null
            const seen = new Set<string>()
            do {
                const data = await get("/v2/stocks/bars", { symbols: symbols.join(","), start, end,
                    timeframe: "1Day", limit: "10000", adjustment: "split",
                    ...(pageToken ? { page_token: pageToken } : {}) })
                if (!data?.bars || typeof data.bars !== "object" || Array.isArray(data.bars)) {
                    throw new Error("Invalid Alpaca historical bars")
                }
                for (const [symbol, rows] of Object.entries(data.bars)) {
                    if (!Array.isArray(rows) || !symbols.includes(symbol)) throw new Error("Invalid Alpaca historical symbol")
                    const symbolBars = bars[symbol] ??= []
                    symbolBars.push(...rows as Bar[])
                }
                pageToken = data.next_page_token ?? null
                if (pageToken !== null) {
                    if (typeof pageToken !== "string" || !pageToken || seen.has(pageToken)) {
                        throw new Error("Invalid Alpaca historical page token")
                    }
                    seen.add(pageToken)
                }
            } while (pageToken)
            return new Map(symbols.map(symbol => {
                const series = bars[symbol] ?? []
                const summary: History = screenerHistory(session.day, series)
                if (completed) {
                    summary.completedBar = series.find(bar => dateOfBar(bar) === session.day)
                    summary.week = screenerWeek(session.day, series)
                }
                return [symbol, summary]
            }))
        },
    }
}

type AlpacaData = ReturnType<typeof alpacaScreenerData>
type Publish = (session: string, asOf: string, rows: ReturnType<typeof screenerRow>[]) => Promise<boolean>

/** Fetch the expensive six-month baselines once per session and persist only the summaries. */
export async function prepareScreenerHistory(
    symbols: string[], session: Session, data: Pick<AlpacaData, "history">, completed = false,
) {
    const history = new Map<string, History>()
    for (let offset = 0; offset < symbols.length; offset += 100) {
        const batch = await data.history(symbols.slice(offset, offset + 100), session, completed)
        for (const [symbol, row] of batch) history.set(symbol, row)
    }
    return { day: session.day, rows: history }
}

export async function refreshAlpacaScreener(input: {
    references: ScreenerReference[]
    history: Awaited<ReturnType<typeof prepareScreenerHistory>>
    data: Pick<AlpacaData, "snapshots">
    publish: Publish
    now?: () => number
}) {
    const now = input.now ?? Date.now
    const started = now()
    const session = screenerSession(started)
    if (!session) return "closed"
    if (input.history.day !== session.day) throw new Error("Missing current session history")
    const cohort = screenerCohort(input.references)
    if (cohort.some(reference => !input.history.rows.has(reference.symbol) || (reference.sharesAsOf !== null && reference.sharesAsOf > session.day))) {
        throw new Error("History and Russell ETF reference do not match the session cohort")
    }

    const rows: ReturnType<typeof screenerRow>[] = []
    for (let offset = 0; offset < cohort.length; offset += 400) {
        const batch = cohort.slice(offset, offset + 400)
        if (now() >= session.close) return "closed"
        const snapshots = await input.data.snapshots(batch.map(row => row.symbol))
        const receivedAt = now()
        for (const row of batch) {
            rows.push(screenerRow(row, snapshots[row.symbol], input.history.rows.get(row.symbol), session, receivedAt))
        }
    }
    if (now() >= session.close) return "closed"
    // Use the start time as the version to reject out-of-order overlapping jobs.
    return await input.publish(session.day, new Date(started).toISOString(), rows) ? "published" : "superseded"
}
