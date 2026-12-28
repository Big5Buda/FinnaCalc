import { timingSafeEqual } from "node:crypto"
import { runPrivateScreener } from "../../refresh"

export const config = { background: true }

export default async (request: Request) => {
    const token = process.env.ALPACA_SCREENER_JOB_TOKEN
    const supplied = Buffer.from(request.headers.get("authorization") ?? "")
    const expected = Buffer.from(`Bearer ${token}`)
    if (request.method !== "POST" || !token || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return new Response(null, { status: 401 })
    }

    const {
        ALPACA_SCREENER_DATA_KEY: key, ALPACA_SCREENER_DATA_SECRET: secret, ALPACA_SCREENER_FEED: feed,
        ALPACA_SCREENER_SUPABASE_URL: origin, ALPACA_SCREENER_SUPABASE_SERVICE_KEY: databaseKey,
    } = process.env
    if (!key || !secret || !origin || !databaseKey || (feed !== "iex" && feed !== "sip" && feed !== "delayed_sip")) {
        throw new Error("Screener market data and database configuration missing")
    }

    await runPrivateScreener({ key, secret, feed, origin, databaseKey })
}
