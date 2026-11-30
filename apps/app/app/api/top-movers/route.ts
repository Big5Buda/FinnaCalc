import { NextResponse } from "next/server";
import { companyNames } from "@/lib/investing/names";
import { marketRankings } from "@/lib/market-provider/supplemental";
import { marketReference } from "@/lib/market-provider/production";
import { marketError } from "@/lib/market-provider/route-response";

// Full-market ranks require a source with comparable market-wide coverage.
export const dynamic = "force-dynamic";

export async function GET() {
    try {
        const { gainers, losers } = await marketRankings().movers(10);
        const assets = await marketReference([...gainers, ...losers].map(row => row.symbol));
        const names = new Map(assets.map(entry => [entry.symbol, entry.name]));

        const resolved = await companyNames([...gainers, ...losers].map((row) => row.symbol));

        const shape = (rows: { symbol: string; price: number; change: number; percent_change: number }[]) =>
            rows.slice(0, 5).map((row) => ({
                symbol: row.symbol,
                name: resolved[row.symbol] ?? names.get(row.symbol) ?? row.symbol,
                price: row.price,
                change: row.change,
                changesPercentage: row.percent_change,
            }));

        return NextResponse.json({ topGainers: shape(gainers), topLosers: shape(losers) });
    } catch (error) {
        return marketError(error, "Full-market rankings are unavailable.");
    }
}
