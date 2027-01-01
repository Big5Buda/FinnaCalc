import { unstable_cache } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { forMarketBatch, MarketUnavailable, marketDatabase } from "@/lib/market-provider/acquisition";
import { easternInstant, equityCalendarCovers, equityClock, equityCloseMinute, previousEquitySession } from "@/lib/market-provider/equity-sessions";
import { evaluatePair, servedDailyRankings, type EvidenceRow } from "@/lib/market-provider/overnight-rankings";
import { productionMarket } from "@/lib/market-provider/production";
import { SECTOR_UNIVERSE } from "@/lib/investing/catalog";
import type { MarketBar } from "@/lib/market-provider/contracts";

export const dynamic = "force-dynamic";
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

const PUBLIC_CATALOGUE = new Map(SECTOR_UNIVERSE.flatMap(sector =>
    sector.stocks.map(stock => [stock.symbol, stock.name] as const)));
const PUBLIC_SYMBOLS = [...PUBLIC_CATALOGUE.keys()];
const DAY = 86_400_000;

function num(params: URLSearchParams, key: string): number | null {
    const raw = params.get(key);
    if (raw === null || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

function publicRow(symbol: string, name: string, target: string, evidence: EvidenceRow["evidence"],
    series: MarketBar[]): ScreenerRow {
    const { close, priorClose, volume } = evidence;
    const previousVolumes = series.filter(bar => {
        const day = bar.t.slice(0, 10);
        return day < target && equityCloseMinute(day) !== null && Number.isFinite(bar.v) && bar.v >= 0;
    }).map(bar => bar.v);
    const average = previousVolumes.length ? previousVolumes.reduce((sum, value) => sum + value, 0) / previousVolumes.length : null;
    return { symbol, company: name, exchange: "", price: close, change: close - priorClose,
        changePct: (close / priorClose - 1) * 100, volume, avgVolume: average,
        relVolume: average && average > 0 ? volume / average : null,
        dayHigh: null, dayLow: null, prevClose: priorClose };
}

async function completedScreen(now: number) {
    const today = equityClock(now);
    if (!equityCalendarCovers(today.day)) throw new MarketUnavailable("capacity");
    const close = equityCloseMinute(today.day);
    const latest = close !== null && today.minute >= close + 30 ? today.day : previousEquitySession(today.day);
    if (!latest) throw new MarketUnavailable("capacity");
    const start = new Date(Date.parse(latest) - 32 * DAY);
    const market = productionMarket();
    const cached = await market.cachedHistory(PUBLIC_SYMBOLS, "1Day", start, 30, "split");
    const history = new Map<string, MarketBar[]>();
    cached.forEach((reading, index) => {
        if (reading) history.set(PUBLIC_SYMBOLS[index], reading.series);
    });

    // Reuse the already-approved public-provider cohort when present. This RPC
    // reads Finazon's evidence, not the private Screener or its symbol universe.
    const db = marketDatabase();
    const approved = await servedDailyRankings(db).catch(() => null);
    const priorSession = previousEquitySession(latest);
    if (db && approved && (approved.sessionDate === latest || approved.sessionDate === priorSession)) {
        const evidence = await db("market_ranking_evidence", { p_target: approved.sessionDate })
            .catch(() => null) as EvidenceRow[] | null;
        if (evidence?.length) {
            // The approved snapshot defines the exact measured cohort.
            const approvedSymbols = new Set(approved.scope.symbols);
            const measured = evidence.filter(row => approvedSymbols.has(row.symbol));
            if (measured.length === approvedSymbols.size && measured.length >= PUBLIC_SYMBOLS.length) {
                const histories = new Map<string, MarketBar[]>();
                for (let i = 0; i < measured.length; i += 120) {
                    const batch = measured.slice(i, i + 120);
                    const readings = await market.cachedHistory(batch.map(row => row.symbol), "1Day", start, 30, "split");
                    readings.forEach((reading, index) => {
                        if (reading) histories.set(batch[index].symbol, reading.series);
                    });
                }
                return { asOf: approved.asOf, rows: measured.map(row =>
                    publicRow(row.symbol, row.name, approved.sessionDate, row.evidence, histories.get(row.symbol) ?? [])) };
            }
        }
    }

    function ranked(target: string) {
        const prior = previousEquitySession(target);
        if (!prior) return [];
        return PUBLIC_SYMBOLS.flatMap(symbol => {
            const series = history.get(symbol) ?? [];
            const pair = evaluatePair(series, prior, target);
            return pair.kind === "done" ? [publicRow(symbol, PUBLIC_CATALOGUE.get(symbol)!, target, pair.evidence, series)] : [];
        });
    }

    // On a cold catalogue, reuse the same acquisition keys and shared
    // quota as the public stock charts. A partial refresh may not displace
    // broader results from the previous completed session.
    const needsLatest = PUBLIC_SYMBOLS.filter(symbol =>
        !history.get(symbol)?.some(bar => bar.t.slice(0, 10) === latest));
    await forMarketBatch(needsLatest, async symbol => {
        if (Date.now() - now > 20_000) return;
        try {
            const reading = await market.history(symbol, "1Day", start, 30, "split");
            history.set(symbol, reading.series);
        } catch (error) {
            if (!(error instanceof MarketUnavailable)) throw error;
        }
    });

    const minimum = Math.ceil(PUBLIC_SYMBOLS.length / 2);
    let target: string | null = latest;
    for (let attempts = 0; target && attempts < 3; attempts++, target = previousEquitySession(target)) {
        const rows = ranked(target);
        const end = equityCloseMinute(target);
        const stamp = end === null ? null : easternInstant(target, end);
        if (rows.length >= minimum && stamp !== null) return { rows, asOf: new Date(stamp).toISOString() };
    }
    throw new MarketUnavailable("capacity");
}

const screenSnapshot = unstable_cache(
    () => completedScreen(Date.now()), ["public-completed-screener-v1"], { revalidate: 120 },
);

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
        const { rows: available, asOf } = await screenSnapshot();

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
            universeLabel: "Tracked U.S. stocks · completed trading session",
            volumeBasis: "completed-public",
            asOf,
            ...(asked.length > 0 ? { unsupported: asked } : {}),
        }, { headers: { "Cache-Control": "public, max-age=60" } });
    } catch (error) {
        const status = error instanceof MarketUnavailable ? 503 : 500;
        return NextResponse.json({
            rows: [],
            preset: merged ? null : preset,
            error: "Screener data is unavailable.",
        }, { status, headers: { "Cache-Control": "no-store" } });
    }
}
