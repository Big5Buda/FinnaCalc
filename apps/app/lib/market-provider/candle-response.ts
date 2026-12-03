import { type BarAdjustment, type BarTimeframe, type MarketBar } from "./contracts";
import { equityClock, equityCloseMinute, isClosingObservation, isRegularBar, previousEquitySession } from "./equity-sessions";

// Range pill → (timeframe, how far back).
//
// How many rows to ask for is NOT a property of the range: it depends on the
// bar size, which the candlestick view overrides per request. See rowsFor.
const RANGES: Record<string, { timeframe: BarTimeframe; days: number }> = {
    "1D": { timeframe: "5Min", days: 7 },
    "1W": { timeframe: "30Min", days: 9 },
    "1M": { timeframe: "1Day", days: 32 },
    "1Y": { timeframe: "1Day", days: 370 },
    // Five years, weekly: the longest window the app offers, and a promise
    // we can keep. The free plan's history runs out around July 2020 for
    // every older listing checked, so a pill reading "all time" would be a
    // lie next to a company that listed in 1980. Five years sits inside that
    // floor with room to spare, and about 260 weekly bars is well under the
    // limit. Whether five years happens to BE a given symbol's whole life is
    // answered per symbol below, since anything that listed recently really
    // is complete.
    "5Y": { timeframe: "1Week", days: 365 * 5 + 7 },
    // Kept so app builds already shipping "ALL" keep working. New callers
    // should ask for 5Y and say five years.
    ALL: { timeframe: "1Week", days: 365 * 20 },
};

// The candlestick view can ask for its own interval.
const INTERVALS: Record<string, BarTimeframe> = {
    "1min": "1Min",
    "5min": "5Min",
    "15min": "15Min",
    "30min": "30Min",
    "1h": "1Hour",
    "1day": "1Day",
    "1week": "1Week",
};

/**
 * Bars a trading day can hold at each size, counting extended hours.
 *
 * Deliberate over-estimates. Asking for more rows than exist costs nothing;
 * asking for fewer silently truncates, and Alpaca truncates from the START of
 * the window, so the bars lost are the newest ones.
 */
const BARS_PER_DAY: Record<BarTimeframe, number> = {
    "1Min": 960,
    "5Min": 192,
    "15Min": 64,
    "30Min": 32,
    "1Hour": 16,
    "1Day": 1,
    "1Week": 0.25,
};

/** Alpaca's largest page. */
const MAX_ROWS = 10_000;

/**
 * How many rows this window needs at this bar size.
 *
 * The limit used to be a property of the range pill, which was right only
 * while every pill used its own default bar size. The candlestick view asks
 * for its own interval, and a month of 30-minute bars against the 1M preset's
 * 40-row limit returned two and a half days of a month-old window: a chart
 * labelled "1M" that had not reached the last four weeks. A week of
 * 5-minute bars stopped two sessions short, and a day of 1-minute bars came
 * back as the previous session, cut off mid-morning.
 *
 * So the rows follow the bars, not the pill.
 */
function rowsFor(timeframe: BarTimeframe, days: number): number {
    const needed = Math.ceil(BARS_PER_DAY[timeframe] * days * 1.1);
    return Math.min(MAX_ROWS, Math.max(100, needed));
}

/**
 * Which exchange day a bar belongs to.
 *
 * Bars are stamped in UTC, and the old code took `t.slice(0, 10)`. That agrees
 * with New York from 00:00 to 19:59 ET and then files the 20:00 ET
 * extended-hours bar under tomorrow, so a late print could invent a session
 * containing exactly one bar.
 */
const exchangeDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
}).format;

// Match the native line threshold. A fuller prior session takes precedence
// over the first few prints, while Analysis receives today's points separately.
const MIN_SESSION_BARS = 4;

type Bar = MarketBar;

/**
 * The most recent session that can actually be drawn, plus the close before it.
 *
 * The rule used to be "keep every bar sharing the last bar's date", which
 * breaks in the hour before the open. The free plan serves the IEX feed, one
 * venue out of many, so pre-market prints are sparse: measured on a normal
 * morning, AAPL printed two pre-market bars all day and thinner names printed
 * none. The instant one of those lone bars arrived, the old rule threw away
 * the entire previous session and returned a single point, and a single point
 * draws as an empty card. That is what a user opening the app at 08:50 saw.
 *
 * So: walk back from the newest exchange day and take the first one holding
 * enough bars to plot. A real pre-market session with a handful of prints is
 * kept, extended hours included, which is the "show me pre-market if we have
 * it" half. A day holding one stray print falls through to yesterday, which is
 * the "otherwise show me the last session" half.
 *
 * The chosen date is returned so the app can say which day it is drawing
 * rather than labelling a stale session "today".
 */
export const intervalMinutes: Partial<Record<BarTimeframe, number>> = {
    "1Min": 1, "5Min": 5, "15Min": 15, "30Min": 30, "1Hour": 60,
}

function latestDrawableSession(
    series: Bar[], timeframe?: BarTimeframe
): { date: string; bars: Bar[]; previousClose: number | null; previousCloseAt: number | null } | null {
    if (series.length === 0) return null;

    const byDate = new Map<string, Bar[]>();
    for (const bar of series) {
        const day = exchangeDate(new Date(bar.t));
        const bucket = byDate.get(day);
        if (bucket) bucket.push(bar);
        else byDate.set(day, [bar]);
    }

    const days = [...byDate.keys()].sort();
    let date = days.slice().reverse().find(day => (byDate.get(day)?.length ?? 0) >= 2) ?? days[days.length - 1];
    for (let i = days.length - 1; i >= 0; i--) {
        if ((byDate.get(days[i]) as Bar[]).length >= MIN_SESSION_BARS) {
            date = days[i];
            break;
        }
    }

    // The last close before the chosen session opened, which is the reference
    // a day's move is measured from. It is already inside the window we
    // fetched, so this costs no extra request. Null when the window does not
    // reach back that far, and null means unknown, never zero.
    const earlier = series.filter((bar) => exchangeDate(new Date(bar.t)) < date);
    const priorDay = previousEquitySession(date);
    const minutes = timeframe ? intervalMinutes[timeframe] : undefined;
    const close = minutes ? earlier.find(bar => {
        if (exchangeDate(new Date(bar.t)) !== priorDay) return false;
        const local = equityClock(Date.parse(bar.t));
        return local.minute + minutes === equityCloseMinute(local.day);
    }) : null;
    const previousClose = close?.c ?? null;

    return { date, bars: byDate.get(date) as Bar[], previousClose,
        previousCloseAt: close && minutes ? (Date.parse(close.t) + minutes * 60_000) / 1000 : null };
}

export function closedSessionDisplayUntil(
    series: MarketBar[], timeframe: BarTimeframe, fetchedAt: number, now: number, retention: number,
): number | null {
    const minutes = intervalMinutes[timeframe]
    if (!minutes || fetchedAt <= 0 || fetchedAt + retention <= now / 1000) return null
    const current = equityClock(now)
    const last = series.findLast(bar => isRegularBar(Date.parse(bar.t), minutes, now))
    if (!last) return null
    const completedAt = Date.parse(last.t) + minutes * 60_000
    if (!isClosingObservation(completedAt, now) || completedAt > fetchedAt * 1000 + 1000) return null
    // Refresh promptly if a new regular session is approaching. This lease
    // only applies to the immutable chart and never feeds valuation quotes.
    const toOpen = equityCloseMinute(current.day) !== null && current.minute < 570 ? (570 - current.minute - 1) * 60 : 600
    return Math.min(fetchedAt + retention, now / 1000 + Math.min(600, Math.max(0, toOpen)))
}

export function candleRequest(params: URLSearchParams, now = Date.now()) {
    const range = (params.get("range") ?? "1M").toUpperCase();
    const interval = params.get("interval");

    // Echo back the range actually SERVED, not the one asked for. An unknown
    // range quietly fell through to the 1M preset while the response still
    // said "6M", so a caller could draw one month of bars under a six-month
    // label and never know.
    const served = Object.hasOwn(RANGES, range) ? range : "1M";
    const preset = RANGES[served];
    const timeframe = interval && Object.hasOwn(INTERVALS, interval) ? INTERVALS[interval] : preset.timeframe;
    const start = new Date(now - preset.days * 24 * 60 * 60 * 1000);
    const rows = rowsFor(timeframe, preset.days);

    // Total return rather than price return, for callers asking what a
    // holding actually earned. Charts stay on the split-only default.
    const adjustment: BarAdjustment = params.get("adjustment") === "all" ? "all" : "split";

    return { served, timeframe, start, rows, adjustment, sharedWeek: served === "1W" && interval === null };
}

export function candleResponse(symbol: string, served: string, start: Date, series: MarketBar[], inferCoverage: boolean,
    timeframe?: BarTimeframe, now = Date.now()) {
    // 1D means the latest session, not the last four calendar days: markets
    // close, and a Monday request must not draw Thursday and Friday too.
    // The window above is deliberately wider than a day so a long weekend
    // still returns something; here it's trimmed back to one session.
    const minutes = timeframe ? intervalMinutes[timeframe] : undefined;
    const regular = served === "1D" && minutes
        ? series.filter(bar => isRegularBar(Date.parse(bar.t), minutes, now)) : series;
    const chosen = served === "1D" ? latestDrawableSession(regular, timeframe) : null;
    const trimmed = chosen ? chosen.bars : regular;

    const mapPoints = (bars: MarketBar[]) => bars
        .map((bar) => ({
            t: Math.round(Date.parse(bar.t) / 1000),
            c: bar.c,
            o: bar.o,
            h: bar.h,
            l: bar.l,
        }))
        .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.c));
    const points = mapPoints(trimmed);
    const currentDate = exchangeDate(new Date(now));
    const currentPoints = served === "1D"
        ? mapPoints(regular.filter(bar => exchangeDate(new Date(bar.t)) === currentDate)) : [];

    // On the long window, say whether this is the symbol's whole life or
    // just as far back as the plan reaches.
    //
    // It differs per symbol and the difference is not cosmetic. Every
    // listing older than the free plan's floor comes back starting on the
    // same week (AAPL, KO, GE, XOM and IBM all begin 2020-07-27), so for
    // those "all time" would be a plain lie: Apple listed in 1980.
    // Symbols that listed after the floor really do come back complete,
    // which is why RDDT starts at its 2024 IPO and HOOD at its 2021 one.
    //
    // Decided from the request rather than a hardcoded floor date, so it
    // cannot rot if the plan's horizon moves: a symbol whose first bar
    // sits at the edge of the window we asked for was already trading
    // before it, and one whose first bar is well inside the window began
    // there. The tolerance leans toward reporting "not complete", because
    // over-disclosing costs a sentence and under-disclosing is a false
    // claim about what the user is looking at.
    let coversAllHistory: boolean | undefined;
    let earliest: string | undefined;
    if ((served === "5Y" || served === "ALL") && points.length > 0) {
        const firstBar = points[0].t * 1000;
        const TOLERANCE_MS = 14 * 24 * 60 * 60 * 1000;
        coversAllHistory = inferCoverage && firstBar > start.getTime() + TOLERANCE_MS;
        earliest = exchangeDate(new Date(firstBar));
    }

    // `session` and `previousClose` ride along on 1D only. The app needs
    // both to be honest: which day it is actually drawing, and the close
    // the day's move is measured against.
    return {
        symbol,
        range: served,
        points,
        ...(chosen ? { session: chosen.date, previousClose: chosen.previousClose, previousCloseAt: chosen.previousCloseAt } : {}),
        ...(currentPoints.length >= 2 ? { currentSession: {
            session: currentDate, points: currentPoints, asOf: currentPoints.at(-1)!.t,
        } } : {}),
        ...(coversAllHistory === undefined ? {} : { coversAllHistory, earliest }),
    };
}
