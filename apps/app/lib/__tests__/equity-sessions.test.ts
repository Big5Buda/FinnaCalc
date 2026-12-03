import { describe, expect, it } from "vitest"
import { candleResponse, closedSessionDisplayUntil } from "../market-provider/candle-response"
import type { MarketBar } from "../market-provider/contracts"
import { equityCloseMinute, isClosingObservation, previousEquitySession } from "../market-provider/equity-sessions"
import { displayChartReading, readingIsCurrent } from "../market-provider/production"
import type { QuoteReading } from "../market-provider/finazon"

const moment = (value: string) => Date.parse(value)
const bar = (t: string, c: number): MarketBar => ({ t, c, o: c, h: c, l: c, v: 200 })
const source = (observedAt: string, fetchedAt: string): QuoteReading => ({
    basis: "chart-close", fetchedAt: moment(fetchedAt) / 1000, expiresAt: moment(fetchedAt) / 1000 + 300,
    observation: { price: 110, observedAt, previousClose: 100, open: null, high: null, low: null, volume: null, high52: null, low52: null },
})

describe("regular equity sessions", () => {
    it("finds the early-session baseline after Thanksgiving and excludes extended-hours/future prints", () => {
        const series = [
            bar("2026-11-27T17:55:00Z", 100), bar("2026-11-27T18:00:00Z", 104),
            bar("2026-11-30T14:25:00Z", 130), bar("2026-11-30T14:30:00Z", 110),
            bar("2026-11-30T14:35:00Z", 113), bar("2026-11-30T14:40:00Z", 114),
        ]
        expect(equityCloseMinute("2026-11-26")).toBeNull()
        expect(previousEquitySession("2026-11-30")).toBe("2026-11-27")
        const now = moment("2026-11-30T14:40:00Z")
        const response = candleResponse("AMZN", "1D", new Date(now - 5 * 86_400_000), series, false, "5Min", now)
        expect(response.session).toBe("2026-11-30")
        expect(response.previousClose).toBe(100)
        expect(response.previousCloseAt).toBe(moment("2026-11-27T18:00:00Z") / 1000)
        expect(response.points.map(p => p.c)).toEqual([110, 113])
    })

    it("retains only a proved completed close while the regular market is shut", () => {
        const close = "2026-12-04T21:00:00Z"
        for (const checked of ["2026-12-04T23:50:00Z", "2026-12-05T01:01:00Z", "2026-12-05T05:05:00Z", "2026-12-05T16:00:00Z"]) {
            const now = moment(checked)
            expect(isClosingObservation(moment(close), now)).toBe(true)
            const reading = source(close, new Date(now - 600_000).toISOString())
            expect(displayChartReading(reading, now)?.observation.previousClose).toBe(100)
            expect(readingIsCurrent(reading, now)).toBe(false)
            expect(displayChartReading({ ...reading, observation: { ...reading.observation, observedAt: "2026-12-04T20:55:00Z" } }, now)).toBeNull()
        }
        expect(isClosingObservation(moment(close), moment("2026-12-07T14:30:00Z"))).toBe(false)
    })

    it("serves a retained regular close without re-acquiring or changing its observation", () => {
        const now = moment("2026-12-02T23:50:00Z")
        const acquired = moment("2026-12-02T21:01:00Z") / 1000
        const retained = [bar("2026-12-02T20:55:00Z", 115), bar("2026-12-02T21:05:00Z", 145)]
        expect(closedSessionDisplayUntil(retained, "5Min", acquired, now, 172800)).toBe(now / 1000 + 600)
        expect(closedSessionDisplayUntil(retained, "5Min", acquired - 300, now, 172800)).toBeNull()
        expect(closedSessionDisplayUntil(retained.slice(1), "5Min", acquired, now, 172800)).toBeNull()
        expect(closedSessionDisplayUntil(retained, "5Min", acquired, moment("2026-12-03T14:30:00Z"), 172800)).toBeNull()
    })

    it("accepts a fresh regular-session reading without waiting for closing time", () => {
        const r = source("2026-12-02T16:05:00Z", "2026-12-02T16:05:07Z")
        expect(displayChartReading(r, moment("2026-12-02T16:06:00Z"))).toEqual(r)
    })
})
