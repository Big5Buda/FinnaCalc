import { NextRequest, NextResponse } from "next/server";
import { companyNames } from "@/lib/investing/names";
import { fetchQuotes, type LiveQuote } from "@/lib/quotes";
import { productionMarket } from "@/lib/market-provider/production";
import { MarketUnavailable } from "@/lib/market-provider/acquisition";
import { marketRankings } from "@/lib/market-provider/supplemental";
import type { MarketBar, MarketListing } from "@/lib/market-provider/contracts";

// Keep the activity-based universe and ordering for a compatible ranked feed.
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

/** How many symbols a preset pulls before filtering. */
const UNIVERSE = 100;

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
    // A ranking has to see every row before it can pick a top, so the early
    // break below is only safe when the universe already arrives in order.
    const rankHere = merged || sortKey !== null;

    const asked = UNSUPPORTED.filter((key) => params.get(key));

    try {
        const { mostActives, movers } = marketRankings();
        const symbols: string[] = [];
        if (merged) {
            // One extra upstream call, not two: a single movers request
            // already returns both sides, and the preset branch below has
            // always thrown one of them away.
            const [actives, both] = await Promise.all([
                mostActives(UNIVERSE, "volume"),
                movers(50),
            ]);
            const seen = new Set<string>();
            for (const entry of [...actives, ...both.gainers, ...both.losers]) {
                if (entry.symbol && !seen.has(entry.symbol)) {
                    seen.add(entry.symbol);
                    symbols.push(entry.symbol);
                }
            }
        } else if (preset === "actives") {
            symbols.push(...(await mostActives(UNIVERSE, "volume")).map(entry => entry.symbol));
        } else {
            const { gainers, losers } = await movers(50);
            symbols.push(...(preset === "gainers" ? gainers : losers).map(entry => entry.symbol));
        }
        if (symbols.length === 0) {
            return NextResponse.json({
                rows: [],
                preset: merged ? null : preset,
                universeSize: 0,
                unsupported: asked,
            });
        }

        // Ranking is only meaningful against the complete ranked feed. A
        // cold/partial enrichment must never be sold as a smaller screener.
        const start = new Date(Date.now() - 32 * 86400_000);
        const candidates = [...new Set(symbols)];
        if (candidates.length > 200) throw new MarketUnavailable("capacity");
        const quotes = new Map<string, LiveQuote>();
        const listings = new Map<string, MarketListing>();
        const historyBySymbol = new Map<string, MarketBar[]>();
        for (let offset = 0; offset < candidates.length; offset += 120) {
            const page = candidates.slice(offset, offset + 120);
            const [readings, history] = await Promise.all([
                fetchQuotes(page, "none"), productionMarket().cachedDaily(page, start, 25),
            ]);
            for (const [symbol, row] of readings.quotes) quotes.set(symbol, row);
            for (const [symbol, row] of readings.listings) listings.set(symbol, row);
            for (const [index, row] of history.entries()) if (row) historyBySymbol.set(page[index], row);
        }
        if (candidates.some(symbol => !quotes.has(symbol) || quotes.get(symbol)?.isStale
            || (relVolumeMin !== null || sortKey === "relVolume") && !historyBySymbol.has(symbol))) {
            throw new MarketUnavailable("capacity");
        }
        const resolvedNames = await companyNames(candidates);

        const rows: ScreenerRow[] = [];
        for (const symbol of symbols) {
            const quote = quotes.get(symbol)!;
            const { price, change, changePct } = quote;
            const snapshot = quote.reading.observation;
            const volume = snapshot.volume;
            const avgVolume = averageVolume(historyBySymbol.get(symbol));
            const relVolume =
                volume !== null && avgVolume !== null && avgVolume > 0 ? volume / avgVolume : null;

            if (priceMin !== null && price < priceMin) continue;
            if (priceMax !== null && price > priceMax) continue;
            if (volumeMin !== null && (volume === null || volume < volumeMin)) continue;
            if (volumeMax !== null && (volume === null || volume > volumeMax)) continue;
            if (changeMin !== null && (changePct === null || changePct < changeMin)) continue;
            if (changeMax !== null && (changePct === null || changePct > changeMax)) continue;
            // A symbol with no history can't prove it cleared a relative-volume
            // floor, so it drops out rather than being assumed to have.
            if (relVolumeMin !== null && (relVolume === null || relVolume < relVolumeMin)) continue;

            const asset = listings.get(symbol);
            rows.push({
                symbol,
                company: resolvedNames[symbol] ?? asset?.name ?? symbol,
                exchange: asset?.exchange ?? "",
                price,
                change: change,
                changePct: changePct,
                volume,
                avgVolume,
                relVolume,
                dayHigh: snapshot.high,
                dayLow: snapshot.low,
                prevClose: snapshot.previousClose,
            });
            // A preset's own order is its ranking, so the first `limit` rows
            // that clear the filters are the top of it and the rest of the
            // universe cannot beat them. The merge has no inherent order, so
            // it has to see every row before it can pick a top.
            if (!rankHere && rows.length >= limit) break;
        }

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
        } else if (merged) {
            rows.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
        }

        return NextResponse.json({
            rows: rows.slice(0, limit),
            // Null, never a string the app has no case for: the iOS client
            // decodes this into an enum with a plain JSONDecoder, and an
            // unrecognized value throws on the WHOLE response rather than on
            // one field, which would empty the screen instead of one label.
            preset: merged ? null : preset,
            universeSize: symbols.length,
            asOf: new Date().toISOString(),
            ...(asked.length > 0 ? { unsupported: asked } : {}),
        });
    } catch (error) {
        const status = error instanceof MarketUnavailable ? 503 : 500;
        return NextResponse.json({
            rows: [],
            preset: merged ? null : preset,
            error: "Full-market screener data is unavailable.",
        }, { status, headers: { "Cache-Control": "no-store" } });
    }
}
