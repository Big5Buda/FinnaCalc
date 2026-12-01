import type { NextRequest } from "next/server"
import { GET as candles } from "../../../candles/route"
import { GET as dividends } from "../../../dividends/route"
import { GET as history } from "../../../history-batch/route"
import { GET as news } from "../../../news/route"
import { GET as marketNews } from "../../../market-news/route"
import { GET as overview } from "../../../market-overview/route"
import { GET as stats } from "../../../market-stats/route"
import { GET as screener } from "../../../screener/route"
import { GET as sparklines } from "../../../sparklines/route"
import { GET as facts } from "../../../portfolio-facts/route"
import { GET as search } from "../../../stock-search/route"
import { GET as stock } from "../../../stock/route"
import { GET as movers } from "../../../top-movers/route"
import { finazonResponseHeaders } from "@/lib/market-provider/route-response"

export const dynamic = "force-dynamic"
export const maxDuration = 60

const routes = new Map<string, (request: NextRequest) => Promise<Response>>([
    ["candles", candles], ["dividends", dividends], ["history-batch", history],
    ["news", news], ["market-news", marketNews], ["market-overview", overview],
    ["market-stats", stats], ["screener", screener], ["sparklines", sparklines],
    ["portfolio-facts", facts], ["stock-search", search], ["stock", stock], ["top-movers", movers],
])

export async function GET(request: NextRequest, context: { params: Promise<{ route: string }> }) {
    const handle = routes.get((await context.params).route)
    if (!handle) return Response.json({ error: "Market data is unavailable." }, {
        status: 404, headers: finazonResponseHeaders(),
    })
    const response = await handle(request)
    return new Response(response.body, {
        status: response.status, headers: finazonResponseHeaders(response.headers),
    })
}
