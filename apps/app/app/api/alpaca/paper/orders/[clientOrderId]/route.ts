import { defaultAlpacaDeps } from "@/lib/alpaca/deps"
import { getPaperOrder } from "@/lib/alpaca/orders"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: Request, { params }: { params: Promise<{ clientOrderId: string }> }) {
    const { clientOrderId } = await params
    return getPaperOrder(req, defaultAlpacaDeps(req), clientOrderId)
}
