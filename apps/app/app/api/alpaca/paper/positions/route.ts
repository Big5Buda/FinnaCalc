import { getPositions } from "@/lib/alpaca/accounts"
import { defaultAlpacaDeps } from "@/lib/alpaca/deps"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function GET(req: Request) {
    return getPositions(req, defaultAlpacaDeps(req), "paper")
}
