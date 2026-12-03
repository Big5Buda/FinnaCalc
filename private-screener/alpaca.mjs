// Screener operations recovered from apps/app/lib/alpaca.ts at 78bf85d.
const DATA = "https://data.alpaca.markets"
const PAPER = "https://paper-api.alpaca.markets"
const minute = 60_000
const day = 24 * 60 * minute

export function alpacaPaperFeed(env, fetcher = fetch, clock = Date.now) {
    const key = env.FINNA_ALPACA_PAPER_KEY_ID?.trim()
    const secret = env.FINNA_ALPACA_PAPER_SECRET_KEY?.trim()
    if (!key || !secret) return null

    const cache = new Map()
    const pending = new Map()
    async function acquire(origin, path, params, ttl, decode) {
        const url = new URL(path, origin)
        url.search = new URLSearchParams(params).toString()
        const cacheKey = url.href
        const existing = cache.get(cacheKey)
        if (existing && existing.expiresAt > clock()) return existing.data
        if (pending.has(cacheKey)) return pending.get(cacheKey)
        const task = (async () => {
            const response = await fetcher(url, {
                method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6000),
                headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret, Accept: "application/json" },
            })
            if (!response.ok) throw new Error("Alpaca paper data is unavailable.")
            const data = decode(await response.json())
            cache.delete(cacheKey)
            while (cache.size >= 32) cache.delete(cache.keys().next().value)
            cache.set(cacheKey, { data, expiresAt: clock() + ttl })
            return data
        })()
        pending.set(cacheKey, task)
        try { return await task } finally { pending.delete(cacheKey) }
    }

    function array(data) {
        if (!Array.isArray(data)) throw new Error("Unexpected Alpaca data.")
        return data
    }

    function keyed(data) {
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Unexpected Alpaca data.")
        return data
    }

    return {
        // Authenticating this GET on the paper host proves the credentials
        // before using the shared market-data host. No balance or order read.
        activeAssets: () => acquire(PAPER, "/v2/assets", { status: "active", asset_class: "us_equity" }, day, array),
        mostActives: () => acquire(DATA, "/v1beta1/screener/stocks/most-actives",
            { by: "volume", top: "100" }, 5 * minute, data => array(data?.most_actives)),
        movers: () => acquire(DATA, "/v1beta1/screener/stocks/movers", { top: "50" },
            5 * minute, data => ({ gainers: array(data?.gainers), losers: array(data?.losers) })),
        snapshots: symbols => acquire(DATA, "/v2/stocks/snapshots",
            { symbols: [...symbols].sort().join(","), feed: "iex" }, 5 * minute, data => keyed(data?.snapshots ?? data)),
        bars: symbols => acquire(DATA, "/v2/stocks/bars", {
            symbols: [...symbols].sort().join(","), timeframe: "1Day",
            start: new Date(Math.floor(clock() / day) * day - 32 * day).toISOString(),
            limit: String(25 * symbols.length), feed: "iex", adjustment: "split",
        }, 5 * minute, data => keyed(data?.bars)),
    }
}
