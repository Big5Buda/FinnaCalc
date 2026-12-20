import { isAuthFailure, readyConnection } from "./accounts"
import {
    failure, json, NOT_AUTHENTICATED, NOT_CONFIGURED, PROVIDER_UNAVAILABLE,
    RECONNECT_REQUIRED, type AlpacaDeps,
} from "./deps"
import { alpacaRequest } from "./http"

const queries = new Map([
    ["1D", "period=1D&timeframe=5Min"],
    ["1W", "period=7D&timeframe=15Min"],
    ["1M", "period=1M&timeframe=1D"],
    ["1Y", "period=1Y&timeframe=1D"],
    ["5Y", "period=5Y&timeframe=1D"],
    ["ALL", "period=all"],
])

function equityPoints(body: unknown) {
    if (typeof body !== "object" || !body) return null
    const { timestamp, equity } = body as Record<string, unknown>
    if (!Array.isArray(timestamp) || !Array.isArray(equity) || timestamp.length !== equity.length) return null
    const points: { t: number; c: number }[] = []
    for (let index = 0; index < timestamp.length; index++) {
        const t = timestamp[index]
        const c = equity[index]
        if (typeof t !== "number" || !Number.isSafeInteger(t) || t <= 0 || (index > 0 && t <= timestamp[index - 1])) return null
        if (c === null) continue
        if (typeof c !== "number" || !Number.isFinite(c)) return null
        points.push({ t, c })
    }
    return points
}

export async function getPaperPortfolioHistory(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store || !deps.paperTestOwner) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId || userId !== deps.paperTestOwner) return NOT_AUTHENTICATED()
    const range = new URL(req.url).searchParams.get("range") ?? ""
    const query = queries.get(range)
    if (!query) return failure(400, "invalid_range", "Choose an available portfolio chart range.")
    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    const result = await alpacaRequest(deps.fetch, "paper", "GET", "/v2/account/portfolio/history?" + query, ready.auth)
    if (isAuthFailure(result)) return RECONNECT_REQUIRED("paper")
    const points = result.kind === "ok" ? equityPoints(result.body) : null
    if (!points) return PROVIDER_UNAVAILABLE()
    return json({ environment: "paper", accountId: ready.connection.accountId, range, points })
}
