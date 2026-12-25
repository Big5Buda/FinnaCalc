/**
 * Provider payload → FinnaCalc JSON. Monetary amounts and quantities are the
 * provider's own decimal strings, passed through verbatim after a format check.
 * Anything missing or malformed becomes null — never 0, never a guess.
 */

const DECIMAL = /^-?\d{1,20}(?:\.\d{1,20})?$/

export function decimalString(value: unknown): string | null {
    return typeof value === "string" && DECIMAL.test(value) ? value : null
}

function text(value: unknown, max = 128): string | null {
    return typeof value === "string" && value.length > 0 && value.length <= max ? value : null
}

function flag(value: unknown): boolean | null {
    return typeof value === "boolean" ? value : null
}

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** Exact comparison of two non-negative or negative decimal strings. */
export function compareDecimal(a: string, b: string): number {
    const parse = (v: string) => {
        const negative = v.startsWith("-")
        const [whole, fraction = ""] = (negative ? v.slice(1) : v).split(".")
        return { negative, whole, fraction }
    }
    const x = parse(a), y = parse(b)
    const scale = Math.max(x.fraction.length, y.fraction.length)
    const toBig = (p: { negative: boolean; whole: string; fraction: string }) => {
        const n = BigInt(p.whole + p.fraction.padEnd(scale, "0"))
        return p.negative ? -n : n
    }
    const dx = toBig(x), dy = toBig(y)
    return dx === dy ? 0 : dx < dy ? -1 : 1
}

export interface ProviderAccount {
    id: string
    accountNumber: string | null
    status: string | null
    currency: string | null
    cash: string | null
    equity: string | null
    buyingPower: string | null
    tradingBlocked: boolean | null
    accountBlocked: boolean | null
    tradeSuspendedByUser: boolean | null
    patternDayTrader: boolean | null
}

export function parseAccount(body: unknown): ProviderAccount | null {
    const raw = record(body)
    const id = raw && text(raw.id)
    if (!raw || !id) return null
    return {
        id,
        accountNumber: text(raw.account_number, 64),
        status: text(raw.status, 64),
        currency: text(raw.currency, 8),
        cash: decimalString(raw.cash),
        equity: decimalString(raw.equity),
        buyingPower: decimalString(raw.buying_power),
        tradingBlocked: flag(raw.trading_blocked),
        accountBlocked: flag(raw.account_blocked),
        tradeSuspendedByUser: flag(raw.trade_suspended_by_user),
        patternDayTrader: flag(raw.pattern_day_trader),
    }
}

export interface Position {
    symbol: string
    quantity: string | null
    quantityAvailable: string | null
    marketValue: string | null
    side: "long" | "short" | null
    assetClass: string | null
    currentPrice?: string
    averageEntryPrice?: string
    unrealizedGain?: string
}

export function parsePosition(body: unknown): Position | null {
    const raw = record(body)
    const symbol = raw && text(raw.symbol, 32)
    if (!raw || !symbol) return null
    return {
        symbol,
        quantity: decimalString(raw.qty),
        quantityAvailable: decimalString(raw.qty_available),
        marketValue: decimalString(raw.market_value),
        side: raw.side === "long" || raw.side === "short" ? raw.side : null,
        assetClass: text(raw.asset_class, 32),
        currentPrice: decimalString(raw.current_price) ?? undefined,
        averageEntryPrice: decimalString(raw.avg_entry_price) ?? undefined,
        unrealizedGain: decimalString(raw.unrealized_pl) ?? undefined,
    }
}

export function parsePositions(body: unknown): Position[] | null {
    if (!Array.isArray(body)) return null
    return body.map(parsePosition).filter((p): p is Position => p !== null)
}

export interface Order {
    id: string
    clientOrderId: string
    symbol: string | null
    side: string | null
    type: string | null
    timeInForce: string | null
    limitPrice: string | null
    quantity: string | null
    notional: string | null
    filledQuantity: string | null
    filledAveragePrice: string | null
    /** The provider's status verbatim (new, accepted, filled, rejected, …). */
    status: string | null
    submittedAt: string | null
    filledAt: string | null
    canceledAt: string | null
    failedAt: string | null
    updatedAt: string | null
}

export function parseOrder(body: unknown): Order | null {
    const raw = record(body)
    const id = raw && text(raw.id)
    const clientOrderId = raw && text(raw.client_order_id)
    if (!raw || !id || !clientOrderId) return null
    const status = text(raw.status, 40)
    return {
        id,
        clientOrderId,
        symbol: text(raw.symbol, 32),
        side: text(raw.side, 16),
        type: text(raw.type ?? raw.order_type, 32),
        timeInForce: text(raw.time_in_force, 16),
        limitPrice: decimalString(raw.limit_price),
        quantity: decimalString(raw.qty),
        notional: decimalString(raw.notional),
        filledQuantity: decimalString(raw.filled_qty),
        filledAveragePrice: decimalString(raw.filled_avg_price),
        status: status && /^[a-z_]+$/.test(status) ? status : null,
        submittedAt: text(raw.submitted_at, 64),
        filledAt: text(raw.filled_at, 64),
        canceledAt: text(raw.canceled_at, 64),
        failedAt: text(raw.failed_at, 64),
        updatedAt: text(raw.updated_at, 64),
    }
}

export interface Asset {
    symbol: string
    assetClass: string | null
    exchange: string | null
    status: string | null
    tradable: boolean | null
    fractionable: boolean | null
}

export function parseAsset(body: unknown): Asset | null {
    const raw = record(body)
    const symbol = raw && text(raw.symbol, 32)
    if (!raw || !symbol) return null
    return {
        symbol,
        assetClass: text(raw.class, 32),
        exchange: text(raw.exchange, 32),
        status: text(raw.status, 32),
        tradable: flag(raw.tradable),
        fractionable: flag(raw.fractionable),
    }
}

/** `no_shorting` from GET /v2/account/configurations; null when unreadable. */
export function parseNoShorting(body: unknown): boolean | null {
    const raw = record(body)
    return raw ? flag(raw.no_shorting) : null
}
