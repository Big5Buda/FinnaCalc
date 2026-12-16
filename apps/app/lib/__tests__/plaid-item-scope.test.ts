import { afterEach, beforeEach, expect, it, vi } from "vitest"

const db = vi.hoisted(() => ({ filters: [] as [string, unknown][], rows: [] as unknown[], error: null as unknown, rpc: vi.fn() }))
vi.mock("@supabase/supabase-js", () => ({
    createClient: () => {
        const query: any = {
            select: () => query, order: () => query, delete: () => query,
            eq: (column: string, value: unknown) => { db.filters.push([column, value]); return query },
            then: (resolve: (value: unknown) => unknown) => resolve({ data: db.rows, error: db.error }),
        }
        return { from: () => query, rpc: db.rpc }
    },
}))
import {
    BankConnectionLimitError, InvestmentConnectionLimitError, InvestmentConnectionOwnershipError,
    loadAllItems, loadItems, PlaidStoreUnavailableError, saveItem, claimBalanceRefresh,
} from "../plaid-items"

beforeEach(() => {
    db.filters = []; db.rows = []; db.error = null; db.rpc.mockReset()
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.supabase.co")
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture")
    vi.stubEnv("PLAID_ENV", "production")
})
afterEach(() => vi.unstubAllEnvs())

it("reads only this environment's Items for the requested product", async () => {
    db.rows = [{ item_id: "i", access_token: "access-production-x", institution: null, plaid_env: "production", product: "investments" }]
    const items = await loadItems("user", "investments")
    expect(db.filters).toEqual([["user_id", "user"], ["plaid_env", "production"], ["product", "investments"]])
    expect(items[0]).toMatchObject({ itemId: "i", environment: "production", product: "investments" })
})
it("defaults existing callers to Transactions Items", async () => {
    await loadItems("user")
    expect(db.filters).toContainEqual(["product", "transactions"])
})
it("refuses every scoped read when PLAID_ENV is invalid", async () => {
    vi.stubEnv("PLAID_ENV", "prod")
    await expect(loadItems("user")).rejects.toBeInstanceOf(PlaidStoreUnavailableError)
    await expect(saveItem("user", { itemId: "i", accessToken: "t", institution: null }, 2)).rejects.toBeInstanceOf(PlaidStoreUnavailableError)
})
it("never falls back to an unscoped read when the migration is missing", async () => {
    db.error = { code: "42703", message: "column plaid_items.plaid_env does not exist" }
    await expect(loadItems("user")).rejects.toBeInstanceOf(PlaidStoreUnavailableError)
})
it("teardown sees every environment and keeps unknown legacy rows visible", async () => {
    db.rows = [
        { item_id: "a", access_token: "t", plaid_env: "sandbox", product: "transactions" },
        { item_id: "b", access_token: "t", plaid_env: null, product: "transactions" },
    ]
    const items = await loadAllItems("user")
    expect(db.filters).toEqual([["user_id", "user"]])
    expect(items.map((item) => item.environment)).toEqual(["sandbox", null])
})
it("admits through the scoped function with environment and product", async () => {
    db.rpc.mockResolvedValue({ error: null })
    await saveItem("user", { itemId: "i", accessToken: "access-production-x", institution: "Broker" }, 2, "investments")
    expect(db.rpc).toHaveBeenCalledWith("save_plaid_item_scoped", {
        p_user_id: "user", p_item_id: "i", p_access_token: "access-production-x", p_institution: "Broker",
        p_max_items: 2, p_plaid_env: "production", p_product: "investments",
    })
})
it("maps the database cap and scope conflicts to the product's errors", async () => {
    db.rpc.mockResolvedValue({ error: { message: "plaid_connection_limit_reached" } })
    await expect(saveItem("u", { itemId: "i", accessToken: "t", institution: null }, 2)).rejects.toBeInstanceOf(BankConnectionLimitError)
    await expect(saveItem("u", { itemId: "i", accessToken: "t", institution: null }, 2, "investments")).rejects.toBeInstanceOf(InvestmentConnectionLimitError)
    db.rpc.mockResolvedValue({ error: { message: "item_scope_conflict" } })
    await expect(saveItem("u", { itemId: "i", accessToken: "t", institution: null }, 2, "investments")).rejects.toBeInstanceOf(InvestmentConnectionOwnershipError)
})
it("does not fall back to the unscoped admission function", async () => {
    db.rpc.mockResolvedValue({ error: { code: "PGRST202", message: "Could not find the function public.save_plaid_item_scoped" } })
    await expect(saveItem("u", { itemId: "i", accessToken: "t", institution: null }, 2)).rejects.toBeInstanceOf(PlaidStoreUnavailableError)
    expect(db.rpc).toHaveBeenCalledOnce()
})
it("claims balance cooldowns in this environment", async () => {
    db.rpc.mockResolvedValue({ data: ["a"], error: null })
    expect(await claimBalanceRefresh("u", ["a", "b"], 300)).toEqual(new Set(["a"]))
    expect(db.rpc).toHaveBeenCalledWith("claim_plaid_balance_refresh", { p_user_id: "u", p_item_ids: ["a", "b"], p_plaid_env: "production", p_cooldown_seconds: 300 })
})
