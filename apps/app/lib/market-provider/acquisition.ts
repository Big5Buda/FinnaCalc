import { createHash, randomUUID } from "node:crypto"
import { createClient } from "@supabase/supabase-js"

const defaults = { price: 8, ticker_snapshot: 1, time_series: 4, tickers: 16 } as const
const ceilings = { price: 50, ticker_snapshot: 1, time_series: 20, tickers: 16 } as const
const totalCeiling = Object.values(ceilings).reduce<number>((sum, value) => sum + value, 0)
export type Endpoint = keyof typeof ceilings
export type Acquired = { data: unknown; fetchedAt?: number; expiresAt?: number }
type Value = Acquired
type Claim = { status: string; value?: Value | null }
type Load = { value: Value; negative?: boolean }
type RPC = (name: string, args: Record<string, unknown>) => Promise<unknown>

export class MarketUnavailable extends Error {
    constructor(public readonly reason: "configuration" | "capacity" | "upstream" | "unsupported", public readonly cooldown = 0) {
        super("Market data is unavailable.")
    }
}

function integer(value: string | undefined, fallback: number, maximum: number): number {
    if (value === undefined || !/^\d+$/.test(value)) return fallback
    return Math.min(maximum, Number(value))
}

export function marketQuota(endpoint: Endpoint, env: Readonly<Record<string, string | undefined>> = process.env) {
    return {
        rpm: integer(env["FINAZON_RPM_" + endpoint.toUpperCase()], defaults[endpoint], ceilings[endpoint]),
        total: integer(env.FINAZON_RPM_TOTAL, 24, totalCeiling),
    }
}

export function marketDatabase(): RPC | null {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) return null
    const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    return async (name, args) => {
        const { data, error } = await client.rpc(name, args)
        if (error) throw new MarketUnavailable("configuration")
        return data
    }
}

export class MarketAcquisition {
    private readonly pending = new Map<string, Promise<Value>>()

    constructor(private readonly rpc: RPC | null = marketDatabase(), private readonly env: Readonly<Record<string, string | undefined>> = process.env) {}

    private key(endpoint: Endpoint, params: URLSearchParams): string {
        const sorted = new URLSearchParams(params)
        sorted.sort()
        return createHash("sha256").update("finazon:us_stocks_essential:v2.1:" + endpoint + ":" + sorted).digest("hex")
    }

    async read(endpoint: Endpoint, parameters: URLSearchParams[]): Promise<(Acquired | null)[]> {
        if (!this.rpc) throw new MarketUnavailable("configuration")
        if (!parameters.length) return []
        const keys = parameters.map(params => this.key(endpoint, params))
        if (keys.length > 120) throw new MarketUnavailable("unsupported")
        const result = await this.rpc("market_read", { p_endpoint: endpoint, p_keys: keys }) as Record<string, Acquired>
        return keys.map(key => result?.[key] ?? null)
    }

    async get(endpoint: Endpoint, params: URLSearchParams, freshSeconds: number, load: () => Promise<Load>): Promise<unknown> {
        return (await this.getAcquired(endpoint, params, freshSeconds, load)).data
    }

    async getAcquired(endpoint: Endpoint, params: URLSearchParams, freshSeconds: number, load: () => Promise<Load>): Promise<Acquired> {
        const key = this.key(endpoint, params)
        const pending = this.pending.get(key)
        if (pending) return pending
        if (this.pending.size >= 32) throw new MarketUnavailable("capacity")
        const task = this.acquire(endpoint, key, freshSeconds, load)
        this.pending.set(key, task)
        try { return await task }
        finally { this.pending.delete(key) }
    }

    private async acquire(endpoint: Endpoint, key: string, fresh: number, load: () => Promise<Load>) {
        const rpc = this.rpc
        if (!rpc) throw new MarketUnavailable("configuration")
        const maxRetention = integer(this.env.FINAZON_CACHE_RETENTION_SECONDS, 129600, 172800)
        const { rpm, total } = marketQuota(endpoint, this.env)
        if (rpm === 0 || total === 0) throw new MarketUnavailable("configuration")
        const base = { p_endpoint: endpoint, p_key: key, p_lease: randomUUID() }
        let claim = await rpc("market_acquire", { ...base, p_limit: rpm, p_total_limit: total }) as Claim
        if (claim.status === "busy") {
            await new Promise(resolve => setTimeout(resolve, 300))
            claim = await rpc("market_acquire", { ...base, p_limit: rpm, p_total_limit: total }) as Claim
        }
        if ((claim.status === "hit" || claim.status === "stale") && claim.value) return claim.value
        if (claim.status !== "claimed") throw new MarketUnavailable("capacity")
        let loaded: Load
        try { loaded = await load() }
        catch (error) {
            await rpc("market_finish", { ...base, p_value: null, p_ttl: 0, p_retain: 0,
                p_cooldown: error instanceof MarketUnavailable ? error.cooldown : 0 }).catch(() => undefined)
            if (claim.value) return claim.value
            throw error
        }
        const ttl = Math.min(maxRetention, loaded.negative ? 45 : fresh)
        const fetchedAt = Math.floor(Date.now() / 1000)
        const value = { ...loaded.value, fetchedAt, expiresAt: fetchedAt + (maxRetention === 0 ? fresh : ttl) }
        await rpc("market_finish", { ...base, p_value: ttl > 0 ? value : null,
            p_ttl: ttl, p_retain: loaded.negative ? ttl : maxRetention, p_cooldown: 0 })
        return value
    }
}
