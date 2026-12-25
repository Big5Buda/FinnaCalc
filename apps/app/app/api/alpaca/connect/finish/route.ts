import { finishConnect } from "@/lib/alpaca/connect"
import { defaultAlpacaDeps } from "@/lib/alpaca/deps"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function POST(req: Request) {
    return finishConnect(req, defaultAlpacaDeps(req))
}
