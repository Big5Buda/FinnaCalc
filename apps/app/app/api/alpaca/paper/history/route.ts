import { defaultAlpacaDeps } from "@/lib/alpaca/deps"
import { getPaperPortfolioHistory } from "@/lib/alpaca/history"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function GET(req: Request) {
    return getPaperPortfolioHistory(req, defaultAlpacaDeps(req))
}
