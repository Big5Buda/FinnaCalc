import { disconnect } from "@/lib/alpaca/accounts"
import { defaultAlpacaDeps } from "@/lib/alpaca/deps"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function POST(req: Request) {
    return disconnect(req, defaultAlpacaDeps(req), "paper")
}
