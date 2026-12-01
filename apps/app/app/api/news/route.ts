import { NextRequest, NextResponse } from "next/server";
import {
    BROWSER_UA,
    fetchRssFeed,
    interleaveBySource,
    parseGoogleNewsItems,
} from "@/lib/rss";

// Per-symbol company news.
//
// Interleave the independent Google News and Yahoo Finance RSS feeds.

export const revalidate = 900;

async function fetchGoogleNews(symbol: string): ReturnType<typeof fetchRssFeed> {
    try {
        const q = encodeURIComponent(`${symbol} stock`);
        const res = await fetch(
            `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`,
            {
                headers: { "User-Agent": BROWSER_UA, Accept: "application/rss+xml, application/xml, text/xml, */*" },
                next: { revalidate },
            },
        );
        if (!res.ok) return [];
        return parseGoogleNewsItems(await res.text(), 10);
    } catch {
        return [];
    }
}

export async function GET(request: NextRequest) {
    const symbol = new URL(request.url).searchParams.get("symbol")?.toUpperCase();
    if (!symbol || !/^[A-Z0-9./-]{1,16}$/.test(symbol)) {
        return NextResponse.json({ error: "Symbol is required." }, { status: 400 });
    }

    const [google, yahoo] = await Promise.all([
        fetchGoogleNews(symbol),
        fetchRssFeed(
            "Yahoo Finance",
            `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}`,
            revalidate,
        ),
    ]);

    const articles = interleaveBySource([google, yahoo], 12);
    return NextResponse.json({ symbol, articles });
}
