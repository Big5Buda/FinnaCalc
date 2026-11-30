import { MarketUnavailable } from "./acquisition"

export type MarketMover = { symbol: string; percent_change: number; change: number; price: number }
export type MarketActive = { symbol: string; volume: number; trade_count: number }
export type AnnouncedDividend = {
    symbol: string; rate: number; ex_date?: string; record_date?: string; payable_date?: string;
    process_date?: string; special?: boolean
}

// Provider selection is server code. No request, auth claim, or missing
// setting can select a private provider or silently narrow a ranked universe.
export function marketRankings(): {
    movers(top: number): Promise<{ gainers: MarketMover[]; losers: MarketMover[] }>
    mostActives(top: number, by: "volume" | "trades"): Promise<MarketActive[]>
} {
    throw new MarketUnavailable("unsupported")
}

export function announcedDividends(_symbols: string[], _start: Date, _end: Date): Promise<{
    rows: AnnouncedDividend[]; source: string
}> {
    throw new MarketUnavailable("unsupported")
}
