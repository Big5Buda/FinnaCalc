import { startConnect } from "@/lib/alpaca/connect"
import { defaultAlpacaDeps } from "@/lib/alpaca/deps"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function POST(req: Request) {
    return startConnect(req, defaultAlpacaDeps(req))
}
