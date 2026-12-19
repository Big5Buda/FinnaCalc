import { defaultAlpacaDeps } from "@/lib/alpaca/deps"
import { listPaperOrders, placePaperOrder } from "@/lib/alpaca/orders"

// Paper only. There is deliberately no app/api/alpaca/live/orders route.
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function GET(req: Request) {
    return listPaperOrders(req, defaultAlpacaDeps(req))
}

export function POST(req: Request) {
    return placePaperOrder(req, defaultAlpacaDeps(req))
}
