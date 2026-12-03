// Native contract and rank-before-limit behavior from the Screener at 78bf85d.
const unsupported = ["marketCapMoreThan", "marketCapLowerThan", "betaMoreThan", "betaLowerThan",
    "dividendMoreThan", "dividendLowerThan", "sector", "industry"]
const sortable = new Set(["changePct", "volume", "relVolume", "price", "symbol"])
const symbolFormat = /^[A-Z][A-Z0-9]{0,7}(?:[.-][A-Z0-9]{1,3})?$/
const exchangeDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN
const session = value => Number.isFinite(timestamp(value)) ? exchangeDay.format(timestamp(value)) : null
const positive = value => Number.isFinite(value) && value > 0 ? value : null
const volumeValue = value => Number.isFinite(value) && value >= 0 ? value : null

function limitValue(params, name) {
    const raw = params.get(name)
    if (!raw?.trim()) return null
    const value = Number(raw)
    return Number.isFinite(value) ? value : null
}

function sample(snapshot) {
    for (const [price, time] of [[snapshot?.latestTrade?.p, snapshot?.latestTrade?.t],
        [snapshot?.minuteBar?.c, snapshot?.minuteBar?.t], [snapshot?.dailyBar?.c, snapshot?.dailyBar?.t],
        [snapshot?.prevDailyBar?.c, snapshot?.prevDailyBar?.t]]) {
        if (positive(price) !== null) return { price, time: timestamp(time) }
    }
    return null
}

function ranks(entries) {
    return [...new Set(entries.map(entry => entry?.symbol).filter(symbol => typeof symbol === "string" && symbolFormat.test(symbol)))]
}

function compare(key, direction) {
    return (a, b) => {
        if (key === "symbol") return direction * a.symbol.localeCompare(b.symbol)
        const left = a[key], right = b[key]
        if (left === null) return right === null ? 0 : 1
        if (right === null) return -1
        return direction * (left - right)
    }
}

export async function screen(params, feed, now = Date.now()) {
    const requested = params.get("preset")
    const preset = !requested?.trim() ? null : requested === "gainers" || requested === "losers" ? requested : "actives"
    const asked = unsupported.filter(key => params.has(key))
    const assets = await feed.activeAssets()
    const [active, moved] = await Promise.all([
        preset === null || preset === "actives" ? feed.mostActives() : [],
        preset !== "actives" ? feed.movers() : { gainers: [], losers: [] },
    ])
    const symbols = ranks([...active.slice(0, 100), ...(preset === null || preset === "gainers" ? moved.gainers.slice(0, 50) : []),
        ...(preset === null || preset === "losers" ? moved.losers.slice(0, 50) : [])])
    const [snapshots, bars] = symbols.length ? await Promise.all([feed.snapshots(symbols), feed.bars(symbols)]) : [{}, {}]
    const bySymbol = new Map(assets.flatMap(asset => asset?.symbol ? [[asset.symbol, asset]] : []))
    const limits = [
        ["price", limitValue(params, "priceMoreThan"), limitValue(params, "priceLowerThan")],
        ["volume", limitValue(params, "volumeMoreThan"), limitValue(params, "volumeLowerThan")],
        ["changePct", limitValue(params, "changeMoreThan"), limitValue(params, "changeLowerThan")],
        ["relVolume", limitValue(params, "relVolumeMoreThan"), null],
    ]
    const rows = []
    let asOf = 0
    for (const symbol of symbols) {
        const data = snapshots[symbol]
        const quote = sample(data)
        if (!quote) continue
        const previous = positive(data?.prevDailyBar?.c)
        // A last resort price from the previous bar has no evidenced move.
        const quoteSession = session(Number.isFinite(quote.time) ? new Date(quote.time).toISOString() : null)
        const priorSession = session(data?.prevDailyBar?.t)
        const change = previous !== null && quoteSession && priorSession && quoteSession > priorSession ? quote.price - previous : null
        const observedDay = session(data?.dailyBar?.t)
        const volume = volumeValue(data?.dailyBar?.v)
        const completed = observedDay ? (Array.isArray(bars[symbol]) ? bars[symbol] : [])
            .filter(bar => session(bar?.t) && session(bar.t) < observedDay)
            .map(bar => volumeValue(bar.v)).filter(value => value !== null && value > 0) : []
        const avgVolume = completed.length ? completed.reduce((total, value) => total + value, 0) / completed.length : null
        const row = {
            symbol, company: bySymbol.get(symbol)?.name || symbol, exchange: bySymbol.get(symbol)?.exchange || "",
            price: quote.price, change, changePct: change === null ? null : (change / previous) * 100,
            volume, avgVolume, relVolume: volume !== null && avgVolume !== null ? volume / avgVolume : null,
            dayHigh: positive(data?.dailyBar?.h), dayLow: positive(data?.dailyBar?.l), prevClose: previous,
        }
        if (limits.some(([key, lo, hi]) => (lo !== null || hi !== null)
            && (row[key] === null || (lo !== null && row[key] < lo) || (hi !== null && row[key] > hi)))) continue
        if (Number.isFinite(quote.time) && quote.time <= now) asOf = Math.max(asOf, quote.time)
        rows.push(row)
    }
    const order = params.get("sort")
    if (sortable.has(order)) rows.sort(compare(order, params.get("dir") === "asc" ? 1 : -1))
    else if (preset === null) rows.sort(compare("volume", -1))
    const limit = Math.min(100, Math.max(1, Math.trunc(limitValue(params, "limit") ?? 50)))
    return {
        rows: rows.slice(0, limit), preset, universeSize: symbols.length, asOf: asOf ? new Date(asOf).toISOString() : null,
        ...(asked.length ? { unsupported: asked } : {}),
    }
}
