import type { IncomingMessage, ServerResponse } from "node:http"
import { handleSchedule } from "@vercel/schedules"
import { checkPrivateScreener, publishCompletedScreener, runPrivateScreener, seedCompletedScreener, type WorkerConfig } from "../refresh"

import { refreshScreenerFundamentals } from "../fundamentals"

const scheduledRefresh = handleSchedule(async ({ name }) => {
    if (!["private-screener-open", "private-screener-day", "private-screener-health", "private-screener-fundamentals", "private-screener-seed", "private-screener-completed"].includes(name)
        || process.env.VERCEL_ENV !== "preview") {
        throw new Error("Unexpected Screener schedule or environment")
    }
    const { ALPACA_API_KEY_ID: key, ALPACA_API_SECRET_KEY: secret, NEXT_PUBLIC_SUPABASE_URL: origin,
        SUPABASE_SERVICE_ROLE_KEY: databaseKey } = process.env
    if (!key || !secret || !origin || !databaseKey) throw new Error("Missing Screener credentials")
    const config: WorkerConfig = { key, secret, feed: "iex", origin, databaseKey }
    if (name === "private-screener-completed") {
        console.info("[private-screener] completed SIP", await publishCompletedScreener(config))
        return
    }
    if (name === "private-screener-fundamentals") {
        console.info("[private-screener] fundamentals", await refreshScreenerFundamentals(config))
        return
    }
    if (name === "private-screener-seed") {
        console.info("[private-screener] seed", await seedCompletedScreener(config))
        return
    }
    if (name === "private-screener-health") {
        console.info("[private-screener] verified", await checkPrivateScreener(config))
        return
    }
    const outcome = await runPrivateScreener(config)
    console.info("[private-screener]", outcome)
})

export default async function run(req: IncomingMessage, res: ServerResponse) {
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value)
    }
    if (req.method !== "POST") {
        res.writeHead(405).end()
        return
    }
    // The invocation is private at the Vercel function boundary. The SDK
    // validates the scheduler event shape before work starts.
    const response = await scheduledRefresh(new Request("https://screener.invalid", { method: "POST", headers }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(await response.text())
}
