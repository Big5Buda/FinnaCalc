import { NextResponse } from "next/server";
import { fetchRssFeed, interleaveBySource } from "@/lib/rss";

// General market news for the discover landing's News row and its "View more"
// list.
//
// Independent publisher RSS feeds are interleaved by source.
//
// The cap is generous because the app has somewhere to put the tail: the row
// shows the first handful and "View more" opens the lot with a search box over
// them.

export const revalidate = 900;

const RSS_SOURCES: { name: string; url: string }[] = [
    { name: "CNBC", url: "https://www.cnbc.com/id/100003114/device/rss/rss.html" },
    { name: "MarketWatch", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
    { name: "Seeking Alpha", url: "https://seekingalpha.com/market_currents.xml" },
    { name: "Investing.com", url: "https://www.investing.com/rss/news.rss" },
    { name: "Yahoo Finance", url: "https://finance.yahoo.com/news/rssindex" },
    { name: "NPR Business", url: "https://feeds.npr.org/1006/rss.xml" },
];

export async function GET() {
    const rss = await Promise.all([
        ...RSS_SOURCES.map((s) => fetchRssFeed(s.name, s.url, revalidate)),
    ]);

    const articles = interleaveBySource(rss, 90);
    return NextResponse.json({ articles });
}
