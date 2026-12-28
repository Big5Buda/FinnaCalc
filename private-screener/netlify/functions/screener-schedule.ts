import { screenerSession } from "../../../apps/app/lib/market-provider/alpaca-screener"

// UTC envelope covers both Eastern offsets. The calendar gate also handles early closes.
export const config = { schedule: "*/5 13-20 * * 1-5" }

export default async () => {
    if (!screenerSession(Date.now())) return new Response(null, { status: 204 })
    const { URL: origin, ALPACA_SCREENER_JOB_TOKEN: token } = process.env
    if (!origin || !token) return new Response("Screener job configuration missing", { status: 503 })
    const response = await fetch(new URL("/.netlify/functions/screener-refresh", origin), {
        method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}` },
    })
    if (response.status !== 202) throw new Error(`Screener worker dispatch returned HTTP ${response.status}`)
}
