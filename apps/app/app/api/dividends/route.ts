import { NextRequest, NextResponse } from "next/server";
import { announcedDividends } from "@/lib/market-provider/supplemental";
import { marketError, marketSymbolsParameter } from "@/lib/market-provider/route-response";

export const dynamic = "force-dynamic";

const MAX_SYMBOLS = 60;

/** How far back the paid history reaches. */
const LOOKBACK_DAYS = 400;

/**
 * How far forward to ask for declared dividends. A quarter plus a margin: a
 * board typically declares four to eight weeks before the ex date, so a wider
 * window returns nothing extra and a narrower one clips the next payment.
 */
const LOOKAHEAD_DAYS = 120;

export async function GET(request: NextRequest) {
    const selection = marketSymbolsParameter(request.nextUrl.searchParams.get("symbols"), MAX_SYMBOLS);
    if (!selection?.symbols.length) return NextResponse.json({ error: "symbols is required." }, { status: 400 });
    const { symbols, truncated } = selection;

    const now = Date.now();
    const start = new Date(now - LOOKBACK_DAYS * 86400_000);
    const end = new Date(now + LOOKAHEAD_DAYS * 86400_000);

    try {
        const { rows, source } = await announcedDividends(symbols, start, end);

        const today = new Date().toISOString().slice(0, 10);
        const payments = rows
            .map((row) => {
                // Ex date is the one a dividend is really keyed on, and the one
                // Alpaca always sends. Payable is what a user cares about and
                // is occasionally absent, so it stays nullable rather than
                // being backfilled with the ex date, which would be a date we
                // invented.
                const exDate = row.ex_date ?? null;
                const payDate = row.payable_date ?? null;
                const anchor = payDate ?? exDate;
                if (!anchor || !Number.isFinite(row.rate)) return null;
                return {
                    symbol: row.symbol?.toUpperCase() ?? "",
                    /** Per share, in the listing currency. */
                    rate: row.rate,
                    exDate,
                    payDate,
                    recordDate: row.record_date ?? null,
                    /** Whether the cash has already been paid out. */
                    paid: anchor <= today,
                    special: row.special === true,
                };
            })
            .filter((row): row is NonNullable<typeof row> => row !== null && row.symbol !== "")
            .sort((a, b) => (a.payDate ?? a.exDate ?? "").localeCompare(b.payDate ?? b.exDate ?? ""));

        // Symbols that returned nothing are named, because "Alpaca has no
        // dividend record for this" and "this pays no dividend" are different
        // facts and the card must not print the second one.
        const covered = new Set(payments.map((p) => p.symbol));
        const noRecord = symbols.filter((s) => !covered.has(s));

        return NextResponse.json({
            payments,
            noRecord,
            windowStart: start.toISOString().slice(0, 10),
            windowEnd: end.toISOString().slice(0, 10),
            source,
            ...(truncated.length ? { truncated } : {}),
        });
    } catch (error) {
        return marketError(error, "Announced dividend events are unavailable.");
    }
}
