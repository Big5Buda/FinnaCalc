import { readPublicMarketMovers } from "@/lib/market-provider/private-screener-reader"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const GET = readPublicMarketMovers
