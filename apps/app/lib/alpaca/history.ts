import { isAuthFailure, readyConnection } from "./accounts"
import {
    failure, json, NOT_AUTHENTICATED, NOT_CONFIGURED, PROVIDER_UNAVAILABLE,
    RECONNECT_REQUIRED, type AlpacaDeps,
} from "./deps"
import { alpacaRequest } from "./http"
import { decimalString } from "./normalize"

const queries = new Map([
    ["1D", "period=1D&timeframe=5Min&pnl_reset=no_reset"],
    ["1W", "period=7D&timeframe=15Min&pnl_reset=no_reset"],
    ["1M", "period=1M&timeframe=1D"],
    ["1Y", "period=1Y&timeframe=1D"],
    ["5Y", "period=5A&timeframe=1D"],
    ["ALL", "period=all"],
])

function firstTrade(body: unknown): number | null {
    if (!Array.isArray(body) || body.length !== 1) return null
    const first = body[0]
    if (first?.activity_type !== "FILL" || typeof first.transaction_time !== "string") return null
    const timestamp = Date.parse(first.transaction_time) / 1_000
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null
}

function equityPoints(body: unknown, startedTradingAt: number | null) {
    if (typeof body !== "object" || !body) return null
    const { timestamp, equity, profit_loss, profit_loss_pct } = body as Record<string, unknown>
    if (!Array.isArray(timestamp) || !Array.isArray(equity) || timestamp.length !== equity.length) return null
    const points: { t: number; c: number; gain?: number; percent?: number }[] = []
    const hasReturns = Array.isArray(profit_loss) && Array.isArray(profit_loss_pct)
        && profit_loss.length === timestamp.length && profit_loss_pct.length === timestamp.length
    for (let index = 0; index < timestamp.length; index++) {
        const t = timestamp[index]
        const c = equity[index]
        if (typeof t !== "number" || !Number.isSafeInteger(t) || t <= 0 || (index > 0 && t <= timestamp[index - 1])) return null
        if (c === null) continue
        if (typeof c !== "number" || !Number.isFinite(c)) return null
        if (startedTradingAt !== null && t < startedTradingAt) continue
        const gain = hasReturns ? profit_loss[index] : null
        const fraction = hasReturns ? profit_loss_pct[index] : null
        const percent = typeof fraction === "number" ? fraction * 100 : NaN
        if (typeof gain === "number" && Number.isFinite(gain) && Number.isFinite(percent)) {
            points.push({ t, c, gain, percent })
        } else {
            points.push({ t, c })
        }
    }
    return points
}

const FILL_PAGE_SIZE = 100
const FILL_ID = /^[A-Za-z0-9:_-]{1,128}$/

function parseFill(raw: unknown) {
    if (typeof raw !== "object" || !raw) return null
    const { id, activity_type, transaction_time, symbol, side, qty, price } = raw as Record<string, unknown>
    if (activity_type !== "FILL" || typeof id !== "string" || !FILL_ID.test(id)
        || typeof symbol !== "string" || !/^[A-Z0-9./-]{1,32}$/.test(symbol)
        || (side !== "buy" && side !== "sell") || typeof transaction_time !== "string") return null
    const time = Date.parse(transaction_time) / 1000
    const quantity = decimalString(qty), fillPrice = decimalString(price)
    if (!Number.isFinite(time) || time <= 0 || !quantity || Number(quantity) <= 0
        || !fillPrice || Number(fillPrice) <= 0) return null
    return { id, time, symbol, side, quantity, price: fillPrice }
}

async function getFillPage(req: Request, deps: AlpacaDeps, userId: string): Promise<Response> {
    const cursor = new URL(req.url).searchParams.get("cursor")
    if (cursor !== null && !FILL_ID.test(cursor)) return failure(400, "invalid_cursor", "Invalid fill page.")
    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    const query = new URLSearchParams({ direction: "asc", page_size: String(FILL_PAGE_SIZE) })
    if (cursor) query.set("page_token", cursor)
    const result = await alpacaRequest(deps.fetch, "paper", "GET", "/v2/account/activities/FILL?" + query, ready.auth)
    if (isAuthFailure(result)) return RECONNECT_REQUIRED("paper")
    if (result.kind !== "ok" || !Array.isArray(result.body) || result.body.length > FILL_PAGE_SIZE) {
        return PROVIDER_UNAVAILABLE()
    }
    const fills = result.body.map(parseFill)
    if (fills.some((fill) => fill === null || fill.id === cursor)) return PROVIDER_UNAVAILABLE()
    const nextCursor = fills.length === FILL_PAGE_SIZE ? fills.at(-1)?.id : null
    return json({ environment: "paper", accountId: ready.connection.accountId, fills, nextCursor })
}

export async function getPaperPortfolioHistory(req: Request, deps: AlpacaDeps): Promise<Response> {
    if (!deps.config || !deps.store || !deps.paperTestOwner) return NOT_CONFIGURED()
    const userId = await deps.verifyUser(req)
    if (!userId || userId !== deps.paperTestOwner) return NOT_AUTHENTICATED()
    const search = new URL(req.url).searchParams
    if (search.get("view") === "fills") return getFillPage(req, deps, userId)
    const range = search.get("range") ?? ""
    const query = queries.get(range)
    if (!query) return failure(400, "invalid_range", "Choose an available portfolio chart range.")
    const ready = await readyConnection(deps, userId, "paper")
    if (ready instanceof Response) return ready
    const [result, activity] = await Promise.all([
        alpacaRequest(deps.fetch, "paper", "GET", "/v2/account/portfolio/history?" + query, ready.auth),
        alpacaRequest(deps.fetch, "paper", "GET", "/v2/account/activities/FILL?direction=asc&page_size=1", ready.auth),
    ])
    if (isAuthFailure(result)) return RECONNECT_REQUIRED("paper")
    const startedTradingAt = activity.kind === "ok" ? firstTrade(activity.body) : null
    const points = result.kind === "ok" ? equityPoints(result.body, startedTradingAt) : null
    if (!points) return PROVIDER_UNAVAILABLE()
    return json({ environment: "paper", accountId: ready.connection.accountId, range, points })
}
