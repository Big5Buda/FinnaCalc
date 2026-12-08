// NYSE core equities calendar, cross-listed US equity benchmarks.
// https://www.nyse.com/trade/hours-calendars
const holidays = new Set([
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19",
    "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18",
    "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
    "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
    "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
])
const earlyCloses = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"])
const clock = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
})

export function equityClock(time: number) {
    const parts = Object.fromEntries(clock.formatToParts(time).map(({ type, value }) => [type, value]))
    return { day: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) }
}

// The holiday table above is only authoritative for these years. Outside them a
// weekday holiday would read as a session, so callers that must not guess check this.
export function equityCalendarCovers(day: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= "2026-01-01" && day <= "2028-12-31"
}

/** The UTC instant of a wall-clock minute in New York, or null if that minute does not exist. */
export function easternInstant(day: string, minute: number): number | null {
    const base = Date.parse(day + "T00:00:00Z") + minute * 60_000
    if (!Number.isFinite(base)) return null
    for (const hours of [4, 5]) {
        const time = base + hours * 3_600_000
        const local = equityClock(time)
        if (local.day === day && local.minute === minute) return time
    }
    return null
}

export function equityCloseMinute(day: string): number | null {
    const weekday = new Date(day + "T12:00:00Z").getUTCDay()
    if (!Number.isFinite(weekday) || weekday === 0 || weekday === 6 || holidays.has(day)) return null
    return earlyCloses.has(day) ? 780 : 960
}

export function previousEquitySession(day: string): string | null {
    const date = new Date(day + "T12:00:00Z")
    if (!Number.isFinite(date.getTime())) return null
    for (let i = 0; i < 7; i++) {
        date.setUTCDate(date.getUTCDate() - 1)
        const candidate = date.toISOString().slice(0, 10)
        if (equityCloseMinute(candidate) !== null) return candidate
    }
    return null
}

export function isRegularBar(time: number, minutes: number, now: number): boolean {
    if (!Number.isFinite(time) || time + minutes * 60_000 > now) return false
    const local = equityClock(time)
    const close = equityCloseMinute(local.day)
    return close !== null && local.minute >= 570 && local.minute + minutes <= close
}

export function isClosingObservation(time: number, now: number): boolean {
    if (!Number.isFinite(time) || time > now) return false
    const stamp = equityClock(time), current = equityClock(now)
    const close = equityCloseMinute(stamp.day)
    if (close === null || stamp.minute !== close) return false
    if (current.day === stamp.day) return current.minute >= close
    return (equityCloseMinute(current.day) === null || current.minute < 570) &&
        previousEquitySession(current.day) === stamp.day
}
