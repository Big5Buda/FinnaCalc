import { readPrivateScreener } from "@/lib/market-provider/private-screener-reader"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export function GET(req: Request) {
    return readPrivateScreener(req, false)
}
