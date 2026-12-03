import { equityClock } from "./equity-sessions"
import type { MarketBar } from "./contracts"

// Tesla priced the IPO on June 28. Public TSLA trading began June 29.
export const teslaFirstTradingDay = "2010-06-29"

const firstAffected = "2022-04-26"
const firstPostSplit = "2022-08-25"
const firstPatchMonth = "2022-04"
const lastPatchMonth = "2022-08"
const firstPatchWeek = "2022-04-25"
const lastPatchWeek = "2022-08-22"

// Tesla IR confirmed a 3:1 split on 2022-08-25. Finazon Basic live daily
// data returned all 84 observed sessions in this interval on the old scale
// despite adjust=splits. The smallest affected close was $628.16 and the
// already adjusted closes on either side remained below $500. A migration
// to the normalized basis therefore stops correcting those bars itself.
export function teslaSplitDay(bar: MarketBar): MarketBar {
    const day = equityClock(Date.parse(bar.t)).day
    if (day < firstAffected || day >= firstPostSplit || bar.c <= 500) return bar
    return { ...bar, o: bar.o / 3, h: bar.h / 3, l: bar.l / 3, c: bar.c / 3 }
}

function weekOf(date: string): string {
    const utc = new Date(date + "T12:00:00Z")
    utc.setUTCDate(utc.getUTCDate() - (utc.getUTCDay() + 6) % 7)
    return utc.toISOString().slice(0, 10)
}

export const teslaPatchParams = {
    ticker: "TSLA", interval: "1d", order: "asc", page: "0", page_size: "160",
    prepost: "false", adjust: "splits",
    start_at: String(Date.parse("2022-04-01T04:00:00Z") / 1000),
    end_at: String(Date.parse("2022-09-01T03:59:59Z") / 1000),
}

export function teslaAggregateNeedsPatch(bar: MarketBar, monthly: boolean): boolean {
    const day = equityClock(Date.parse(bar.t)).day
    const bucket = monthly ? day.slice(0, 7) : weekOf(day)
    return monthly ? bucket >= firstPatchMonth && bucket <= lastPatchMonth
        : bucket >= firstPatchWeek && bucket <= lastPatchWeek
}

// Aggregate the actual daily constituents. The split weeks mixed different
// price scales, so dividing the whole provider aggregate corrupts its open
// or close and cannot recover either extreme.
export function teslaReaggregate(series: MarketBar[], daily: MarketBar[], monthly: boolean): MarketBar[] | null {
    const dates = new Set(daily.map(bar => equityClock(Date.parse(bar.t)).day))
    const expected = new Date("2022-04-01T12:00:00Z")
    const through = Date.parse("2022-09-01T12:00:00Z")
    const holidays = new Set(["2022-04-15", "2022-05-30", "2022-06-20", "2022-07-04"])
    for (; expected.getTime() < through; expected.setUTCDate(expected.getUTCDate() + 1)) {
        const day = expected.toISOString().slice(0, 10)
        if (expected.getUTCDay() % 6 !== 0 && !holidays.has(day) && !dates.has(day)) return null
    }
    const key = (bar: MarketBar) => {
        const day = equityClock(Date.parse(bar.t)).day
        return monthly ? day.slice(0, 7) : weekOf(day)
    }
    const buckets = new Map<string, MarketBar>()
    for (const raw of daily) {
        if (!teslaAggregateNeedsPatch(raw, monthly)) continue
        const bar = teslaSplitDay(raw)
        const bucket = key(bar)
        const previous = buckets.get(bucket)
        buckets.set(bucket, previous
            ? { ...previous, c: bar.c, h: Math.max(previous.h, bar.h), l: Math.min(previous.l, bar.l), v: previous.v + bar.v }
            : bar)
    }
    return series.map(bar => {
        const repaired = buckets.get(key(bar))
        // Keep the vendor's bucket timestamp for existing chart alignment.
        return repaired ? { ...repaired, t: bar.t } : bar
    })
}
