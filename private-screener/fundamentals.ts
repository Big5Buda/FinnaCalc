import { randomUUID } from "node:crypto"
import { fundamentalsFrom } from "../apps/app/lib/investing/fundamentals"
import { SEC_HEADERS } from "../apps/app/lib/sec"
import { recoverScreenerShareCount, screenerCohort, screenerSession, type ScreenerReference } from "../apps/app/lib/market-provider/alpaca-screener"
import { screenerDatabase, type WorkerConfig } from "./refresh"

type Input = { as_of: string; equity_reference: ScreenerReference[] }
type SecTicker = { ticker: string; cik_str: number }
const centralDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago",
    year: "numeric", month: "2-digit", day: "2-digit" })
const normalize = (symbol: string) => symbol.replace(/\./g, "-")
const wait = (delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay))

class SecPause extends Error {
    constructor(readonly resumeAt: number) { super("SEC request paused") }
}

export async function refreshScreenerFundamentals(config: WorkerConfig) {
    const deadline = Date.now() + 220_000
    const now = new Date()
    // Keep the rate-limited overnight job out of the intraday writer's window.
    if (screenerSession(now.getTime())) return { status: "market-open" }
    const day = centralDay.format(now)
    const database = screenerDatabase(config)
    const token = randomUUID()
    if (!await database("rpc/alpaca_screener_claim", { p_token: token })) return { status: "busy" }

    try {
        const [input] = await database("alpaca_screener_input?select=as_of,equity_reference") as Input[]
        const cohort = screenerCohort((input?.equity_reference ?? []).map(recoverScreenerShareCount))
        const pending = cohort.filter(row => row.fundamentalsDay !== day)
        if (!pending.length) return { status: "current", remaining: 0 }
        const blockedUntil = Math.max(...cohort.map(row => row.fundamentalsRetryAfter ?? 0))
        if (blockedUntil > Date.now()) return { status: "waiting", remaining: pending.length }

        // EDGAR permits at most 10 requests/second. Use 9 for the one-time
        // bootstrap, leaving headroom for the shared application, then 5 daily.
        const spacing = cohort.some(row => row.capInitialized !== true) ? 112 : 200
        const spacingForRow = (row: ScreenerReference) => row.capInitialized === true ? 200 : spacing
        let nextStart = 0
        let cooldown = 0
        async function read(url: string, interval: number) {
            const start = Math.max(nextStart, Date.now())
            if (start >= deadline || cooldown > Date.now()) throw new SecPause(cooldown)
            nextStart = start + interval
            if (start > Date.now()) await wait(start - Date.now())
            if (cooldown > Date.now()) throw new SecPause(cooldown)
            const response = await fetch(url, { headers: SEC_HEADERS, redirect: "error",
                signal: AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), 10_000))) })
            if (response.status === 429 || response.status === 403) {
                const header = response.headers.get("retry-after")
                const retryAt = header && /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header ?? "")
                cooldown = Math.max(cooldown, Date.now() + 600_000, Number.isFinite(retryAt) ? retryAt : 0)
                throw new SecPause(cooldown)
            }
            if (response.status === 404) return null
            if (!response.ok) throw new Error(`SEC returned HTTP ${response.status}`)
            return response.json()
        }
        const persist = () => database("alpaca_screener_input?singleton=is.true", { equity_reference: cohort },
            "return=minimal", "PATCH")
        let tickerList: Record<string, SecTicker>
        try {
            tickerList = await read("https://www.sec.gov/files/company_tickers.json", spacing)
            if (!tickerList || Object.keys(tickerList).length < 1000) throw new Error("Invalid SEC ticker directory")
        } catch (error) {
            if (!(error instanceof SecPause) || !cooldown) throw error
            cohort[0].fundamentalsRetryAfter = cooldown
            await persist()
            return { status: "limited", remaining: pending.length }
        }
        const tickerToCIKs = new Map<string, Set<number>>()
        const cikToTickers = new Map<number, Set<string>>()
        for (const { ticker, cik_str: cik } of Object.values(tickerList)) {
            if (typeof ticker !== "string" || !Number.isInteger(cik) || cik <= 0) continue
            const symbol = normalize(ticker)
            if (!tickerToCIKs.has(symbol)) tickerToCIKs.set(symbol, new Set())
            if (!cikToTickers.has(cik)) cikToTickers.set(cik, new Set())
            tickerToCIKs.get(symbol)!.add(cik)
            cikToTickers.get(cik)!.add(symbol)
        }

        async function enrich(row: ScreenerReference) {
            const matches = tickerToCIKs.get(normalize(row.symbol))
            const cik = matches?.size === 1 ? [...matches][0] : null
            let facts: ReturnType<typeof fundamentalsFrom> | null = null
            if (cik !== null) {
                const padded = String(cik).padStart(10, "0")
                const document = await read(`https://data.sec.gov/api/xbrl/companyfacts/CIK${padded}.json`, spacingForRow(row))
                if (document !== null) {
                    if (Number(document.cik) !== cik || !document.facts) throw new Error("SEC issuer mismatch")
                    facts = fundamentalsFrom(document, null, now)
                }
            }
            row.epsTtmUsd = facts?.epsTTM ?? null
            if (!row.capInitialized) {
                if (cik !== null && cikToTickers.get(cik)?.size === 1 && facts?.sharesOutstanding &&
                    Number.isSafeInteger(facts.sharesOutstanding) && facts.sharesAsOf &&
                    /^\d{4}-\d{2}-\d{2}$/.test(facts.sharesAsOf) && facts.sharesAsOf <= day) {
                    row.sharesOutstanding = facts.sharesOutstanding
                    row.sharesAsOf = facts.sharesAsOf
                }
                row.capInitialized = true
            }
            row.fundamentalsDay = day
        }
        let processed = 0
        for (let offset = 0; offset < pending.length && Date.now() < deadline && !cooldown; offset += 30) {
            const batch = pending.slice(offset, offset + 30)
            for (let start = 0; start < batch.length && Date.now() < deadline && !cooldown; start += 5) {
                const results = await Promise.allSettled(batch.slice(start, start + 5).map(enrich))
                processed += results.filter(result => result.status === "fulfilled").length
            }
            cohort[0].fundamentalsRetryAfter = cooldown
            await persist()
        }
        return { status: cooldown ? "limited" : "processed", processed, remaining: pending.length - processed,
            withEPS: cohort.filter(row => row.epsTtmUsd !== null).length,
            withMarketCap: cohort.filter(row => row.sharesOutstanding !== null).length }
    } finally {
        await database(`alpaca_screener_lease?token=eq.${token}`, undefined, undefined, "DELETE")
    }
}
