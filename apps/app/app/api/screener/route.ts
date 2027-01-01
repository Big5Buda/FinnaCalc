import { NextRequest, NextResponse } from "next/server";
import { companyNames } from "@/lib/investing/names";
import { fetchQuotes, type LiveQuote } from "@/lib/quotes";
import { productionMarket } from "@/lib/market-provider/production";
import { publicMarketMoverLists } from "@/lib/market-provider/public-market-movers";
import { MarketUnavailable } from "@/lib/market-provider/acquisition";
import { SECTOR_UNIVERSE } from "@/lib/investing/catalog";
import type { MarketBar, MarketListing } from "@/lib/market-provider/contracts";

// Screen the public catalogue without querying the private screener dataset.
export const dynamic = "force-dynamic";
// The merged universe roughly doubles the upstream work and the payload, and
// this route had no ceiling of its own while its siblings set 30.
export const maxDuration = 30;

export type ScreenerPreset = "actives" | "gainers" | "losers";

export interface ScreenerRow {
    symbol: string;
    company: string;
    exchange: string;
    price: number;
    change: number | null;
    changePct: number | null;
    volume: number | null;
    avgVolume: number | null;
    /** Today's volume ÷ the recent session average. 1.0 is a typical day. */
    relVolume: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    prevClose: number | null;
}

/** Filters that needed a fundamentals vendor and have no supported equivalent. */
const UNSUPPORTED = [
    "marketCapMoreThan",
    "marketCapLowerThan",
    "betaMoreThan",
    "betaLowerThan",
    "dividendMoreThan",
    "dividendLowerThan",
    "sector",
    "industry",
];

const PUBLIC_SYMBOLS = [...new Set(SECTOR_UNIVERSE.flatMap(sector => sector.stocks.map(stock => stock.symbol)))];

function num(params: URLSearchParams, key: string): number | null {
    const raw = params.get(key);
    if (raw === null || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

/** Mean volume of the completed sessions in a series, today's bar excluded. */
function averageVolume(series: MarketBar[] | undefined): number | null {
    if (!series || series.length < 2) return null;
    const volumes = series
        .slice(0, -1)
        .map((bar) => bar.v)
        .filter((v) => typeof v === "number" && v > 0);
    if (volumes.length === 0) return null;
    return volumes.reduce((sum, v) => sum + v, 0) / volumes.length;
}

export async function GET(request: NextRequest) {
    const params = request.nextUrl.searchParams;
    const presetParam = params.get("preset");
    // Only an ABSENT or empty preset merges the lists. An unrecognized value
    // still falls back to actives, so a typo cannot silently hand back a
    // different screen than the one that was asked for.
    const merged = presetParam === null || presetParam.trim() === "";
    const preset: ScreenerPreset =
        presetParam === "gainers" || presetParam === "losers" ? presetParam : "actives";

    const limit = Math.min(Math.max(num(params, "limit") ?? 50, 1), 100);
    const priceMin = num(params, "priceMoreThan");
    const priceMax = num(params, "priceLowerThan");
    const volumeMin = num(params, "volumeMoreThan");
    const volumeMax = num(params, "volumeLowerThan");
    const changeMin = num(params, "changeMoreThan");
    const changeMax = num(params, "changeLowerThan");
    const relVolumeMin = num(params, "relVolumeMoreThan");

    const SORTABLE = ["changePct", "volume", "relVolume", "price", "symbol"] as const;
    type SortKey = (typeof SORTABLE)[number];
    const sortParam = params.get("sort");
    const sortKey: SortKey | null =
        sortParam !== null && (SORTABLE as readonly string[]).includes(sortParam)
            ? (sortParam as SortKey)
            : null;
    const ascending = params.get("dir") === "asc";
    const asked = UNSUPPORTED.filter((key) => params.get(key));

    try {
        const start = new Date(Date.now() - 32 * 86400_000);
        const candidates = PUBLIC_SYMBOLS;
        const quotes = new Map<string, LiveQuote>();
        const listings = new Map<string, MarketListing>();
        const historyBySymbol = new Map<string, MarketBar[]>();
        try {
            for (let offset = 0; offset < candidates.length; offset += 120) {
                const page = candidates.slice(offset, offset + 120);
                const [readings, history] = await Promise.all([
                    fetchQuotes(page, "none"), productionMarket().cachedDaily(page, start, 25),
                ]);
                for (const [symbol, row] of readings.quotes) quotes.set(symbol, row);
                for (const [symbol, row] of readings.listings) listings.set(symbol, row);
                for (const [index, row] of history.entries()) if (row) historyBySymbol.set(page[index], row);
            }
        } catch (error) {
            if (!(error instanceof MarketUnavailable)) throw error;
        }

        let universeLabel = "Tracked U.S. stocks with available public market data";
        const measured = candidates.filter(symbol => quotes.get(symbol)?.isStale === false);
        let asOf = measured.map(symbol => quotes.get(symbol)!.asOf).sort()[0];
        let available: ScreenerRow[];
        if (measured.length) {
            const resolvedNames = await companyNames(measured);
            available = measured.map(symbol => {
                const quote = quotes.get(symbol)!;
                const { price, change, changePct } = quote;
                const snapshot = quote.reading.observation;
                const volume = snapshot.volume;
                const avgVolume = averageVolume(historyBySymbol.get(symbol));
                const relVolume = volume !== null && avgVolume !== null && avgVolume > 0 ? volume / avgVolume : null;
                const asset = listings.get(symbol);
                return { symbol, company: resolvedNames[symbol] ?? asset?.name ?? symbol, exchange: asset?.exchange ?? "",
                    price, change, changePct, volume, avgVolume, relVolume,
                    dayHigh: snapshot.high, dayLow: snapshot.low, prevClose: snapshot.previousClose };
            });
        } else {
            const movers = await publicMarketMoverLists();
            if (!movers) throw new MarketUnavailable("capacity");
            const entries = new Map([...movers.mostActive, ...movers.gainers, ...movers.losers].map(row => [row.symbol, row]));
            if (!entries.size) throw new MarketUnavailable("capacity");
            asOf = movers.asOf;
            universeLabel = "Published Market Movers while public quotes are unavailable";
            available = [...entries.values()].map(row => ({
                symbol: row.symbol, company: row.name ?? row.symbol, exchange: "", price: row.price, change: null,
                changePct: row.changePct, volume: row.volume, avgVolume: null, relVolume: null,
                dayHigh: null, dayLow: null, prevClose: null,
            }));
        }

        const rows = available.filter(({ price, volume, changePct, relVolume }) => {
            if (!merged && (
                (preset === "gainers" && !(changePct !== null && changePct > 0))
                || (preset === "losers" && !(changePct !== null && changePct < 0))
                || (preset === "actives" && !(volume !== null && volume > 0))
            )) return false;
            if (priceMin !== null && price < priceMin) return false;
            if (priceMax !== null && price > priceMax) return false;
            if (volumeMin !== null && (volume === null || volume < volumeMin)) return false;
            if (volumeMax !== null && (volume === null || volume > volumeMax)) return false;
            if (changeMin !== null && (changePct === null || changePct < changeMin)) return false;
            if (changeMax !== null && (changePct === null || changePct > changeMax)) return false;
            if (relVolumeMin !== null && (relVolume === null || relVolume < relVolumeMin)) return false;
            return true;
        });

        if (sortKey === "symbol") {
            rows.sort((a, b) => (ascending ? 1 : -1) * a.symbol.localeCompare(b.symbol));
        } else if (sortKey !== null) {
            // A missing number is not a zero and must not win "smallest", so
            // it sorts last whichever way the column is pointing. Same rule
            // the app applies to the rows it already has.
            rows.sort((a, b) => {
                const left = a[sortKey];
                const right = b[sortKey];
                if (left === null && right === null) return 0;
                if (left === null) return 1;
                if (right === null) return -1;
                return (ascending ? 1 : -1) * (left - right);
            });
        } else if (!merged && preset === "gainers") {
            rows.sort((a, b) => b.changePct! - a.changePct!);
        } else if (!merged && preset === "losers") {
            rows.sort((a, b) => a.changePct! - b.changePct!);
        } else {
            rows.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
        }

        return NextResponse.json({
            rows: rows.slice(0, limit),
            // Null, never a string the app has no case for: the iOS client
            // decodes this into an enum with a plain JSONDecoder, and an
            // unrecognized value throws on the WHOLE response rather than on
            // one field, which would empty the screen instead of one label.
            preset: merged ? null : preset,
            universeSize: available.length,
            universeLabel,
            asOf,
            ...(asked.length > 0 ? { unsupported: asked } : {}),
        });
    } catch (error) {
        const status = error instanceof MarketUnavailable ? 503 : 500;
        return NextResponse.json({
            rows: [],
            preset: merged ? null : preset,
            error: "Screener data is unavailable.",
        }, { status, headers: { "Cache-Control": "no-store" } });
    }
}
