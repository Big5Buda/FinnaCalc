import { afterEach, beforeEach, expect, it, vi } from "vitest"

const { completed, verifyUser } = vi.hoisted(() => ({ completed: vi.fn(), verifyUser: vi.fn() }))
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({
    from: (table: string) => ({
        select: (projection: string) => ({
            eq: (field: string, kind: string) => ({
                maybeSingle: () => completed(table, projection, field, kind),
            }),
        }),
    }),
}) }))
vi.mock("@/lib/alpaca/deps", () => ({
    defaultAlpacaDeps: () => ({ config: {}, verifyUser }),
    json: (data: unknown) => Response.json(data),
    failure: (status: number, error: string) => Response.json({ error }, { status }),
}))

import { GET } from "../route"
import { publicCompletedScreenMovers, readPrivateScreener } from "@/lib/market-provider/private-screener-reader"

function request(query: string, headers?: HeadersInit) {
    return new Request("https://finnacalc.com/api/screener?" + query, { headers })
}

const rows = Array.from({ length: 2000 }, (_, i) => ({
    symbol: "T" + String(i).padStart(4, "0"), market_cap_category: i % 2 ? "mid" : "large",
    price_usd: i + 1, volume: i + 1, session_change_pct: 4, change_pct_1m: -5, change_pct_6m: 10,
    relative_volume_1m: 2, relative_volume_6m: 0.5, eps_ttm_usd: 2, pe_ttm: 20,
    internalMarker: "never returned",
}))

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2027-01-01T18:00:00Z"))
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://kesloqtidckaanjtrzmb.supabase.co")
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test")
    completed.mockResolvedValue({ data: { session_date: "2026-12-31", as_of: "2026-12-31T21:00:00Z", payload: rows } })
    verifyUser.mockResolvedValue("owner")
})
afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.resetAllMocks()
})

it("screens one overnight Supabase cohort for guests, signed-in viewers and the owner", async () => {
    const query = "snapshot=completed&cap=mid&changeMoreThan=1&changePeriod=6m&priceLowerThan=5&relVolumeMoreThan=1&sort=price&dir=asc"
    const anonymous = await (await GET(request(query))).json()
    expect(verifyUser).not.toHaveBeenCalled()
    const signedIn = await (await GET(request(query, { Authorization: "Bearer example" }))).json()
    expect(anonymous).toEqual(signedIn)
    const owner = await (await readPrivateScreener(request(query), false)).json()
    expect(anonymous.rows).toEqual(owner.rows)
    expect(anonymous.rows.map((row: { symbol: string }) => row.symbol)).toEqual(["T0001", "T0003"])
    expect(anonymous).toMatchObject({ universeSize: 2000, volumeBasis: "completed-sip" })
    expect(anonymous.rows[0]).not.toHaveProperty("internalMarker")
    expect(completed).toHaveBeenCalledWith("alpaca_screener_completed", "session_date,as_of,payload", "kind", "daily")
})

it("keeps legacy requests on completed data and applies the requested display limit", async () => {
    const result = await (await GET(request("snapshot=intraday&preset=gainers&sort=volume&limit=1"))).json()
    expect(result.rows).toMatchObject([{ symbol: "T1999", changePct: 4, volume: 2000 }])
    expect(completed).toHaveBeenCalledWith("alpaca_screener_completed", "session_date,as_of,payload", "kind", "daily")
})

it("does not substitute another dataset if the saved snapshot is incomplete", async () => {
    completed.mockResolvedValue({ data: { session_date: "2026-12-31", payload: rows.slice(0, 9) } })
    expect((await GET(request(""))).status).toBe(503)
})

it("uses the daily return for an explicit 1-day Screener filter and sort", async () => {
    const day = await (await GET(request("snapshot=completed&changePeriod=1d&changeMoreThan=3&limit=1"))).json()
    const month = await (await GET(request("snapshot=completed&changePeriod=1m&changeMoreThan=3&limit=1"))).json()
    expect(day.rows[0].changePct).toBe(4)
    expect(month.rows).toEqual([])
})

it("publishes completed-session movers only after close and from the same daily rows", async () => {
    completed.mockResolvedValue({ data: {
        session_date: "2026-12-31", as_of: "2026-12-31T21:00:00Z",
        payload: rows.map((row, i) => ({ ...row, session_change_pct: i - 1000 })),
    } })
    const closed = await publicCompletedScreenMovers()
    expect(closed).toMatchObject({ session: "closed", sessionDate: "2026-12-31" })
    expect(closed?.gainers.map(row => row.symbol)).toEqual(["T1999", "T1998", "T1997"])
    expect(closed?.losers).toHaveLength(3)
    expect(closed?.mostActive).toHaveLength(3)
    expect(closed?.scope).not.toHaveProperty("symbols")
    expect(await publicCompletedScreenMovers(Date.parse("2026-12-31T19:00:00Z"))).toBeNull()
})
