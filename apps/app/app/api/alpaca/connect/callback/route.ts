import { connectCallback } from "@/lib/alpaca/connect"
import { defaultAlpacaDeps } from "@/lib/alpaca/deps"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function GET(req: Request) {
    return connectCallback(req, defaultAlpacaDeps(req))
}
