type PublicMover = {
    symbol: string
    name: string | null
    price: number
    volume: number | null
    changePct: number | null
}

type PublicMovers = {
    sessionDate: string
    asOf: string
    delayMinutes: number
    session: "intraday" | "closed"
    scope: { provider: string; volumeBasis: string }
    mostActive: PublicMover[]
    gainers: PublicMover[]
    losers: PublicMover[]
}

/** Shared anonymous source for the public ranking cards and Screener fallback. */
export async function publicMarketMoverLists(): Promise<PublicMovers | null> {
    try {
        const response = await fetch("https://alpaca-paper-test.finnacalc.com/api/alpaca/paper/public-market-movers", {
            redirect: "error", signal: AbortSignal.timeout(5_000), next: { revalidate: 60 },
        })
        return response.ok ? await response.json() as PublicMovers : null
    } catch {
        return null
    }
}
