import { connectionLinkGuard } from "./connection-activity"
import { getPlaidClient } from "./plaid"
import { bankConnectionAllowance, investmentConnectionAllowance } from "./bank-allowance"
import {
    BankConnectionLimitError, BankConnectionOwnershipError, InvestmentConnectionLimitError,
    InvestmentConnectionOwnershipError, loadItemOwner, loadItems, saveItem, type PlaidProduct,
} from "./plaid-items"

/** An exchanged token creates a live, billable Item. Roll back a new Item if
 * the atomic storage admission fails, including a concurrent third login.
 */
export async function linkBankForUser(userId: string, publicToken: string, institution: string | null, headers?: Headers) {
    return linkItemForUser(userId, publicToken, institution, "transactions", headers)
}

/** Same lifecycle for a read-only Investments Item, under its own allowance. */
export async function linkInvestmentsForUser(userId: string, publicToken: string, institution: string | null, headers?: Headers) {
    return linkItemForUser(userId, publicToken, institution, "investments", headers)
}

async function linkItemForUser(
    userId: string, publicToken: string, institution: string | null, product: PlaidProduct, headers?: Headers,
) {
    const investments = product === "investments"
    const LimitError = investments ? InvestmentConnectionLimitError : BankConnectionLimitError
    const OwnershipError = investments ? InvestmentConnectionOwnershipError : BankConnectionOwnershipError
    const cleanup = await connectionLinkGuard(userId)
    if(cleanup) throw new Error("Connection cleanup is finishing or unavailable. Please try linking again shortly.")
    const existing = await loadItems(userId, product)
    const allowance = investments
        ? investmentConnectionAllowance(userId, headers)
        : await bankConnectionAllowance(userId, headers)
    if (existing.length >= allowance) throw new LimitError(allowance)
    const client = getPlaidClient()
    const { data } = await client.itemPublicTokenExchange({ public_token: publicToken })
    try {
        await saveItem(userId, { itemId: data.item_id, accessToken: data.access_token, institution }, allowance, product)
    } catch (error) {
        if (error instanceof OwnershipError) throw error
        if (!(error instanceof LimitError)) {
            // A lost RPC response can hide a committed save. Never revoke an
            // Item that now belongs to this user or someone else.
            let owner: string | null
            try { owner = await loadItemOwner(data.item_id) } catch {
                throw new Error("Your connection's status couldn't be confirmed. Please refresh Connected accounts before linking it again.")
            }
            if (owner === userId) return data.item_id
            if (owner != null) throw new OwnershipError()
        }
        if (!existing.some((item) => item.itemId === data.item_id)) {
            try {
                await client.itemRemove({ access_token: data.access_token })
            } catch {
                // Credentials must never appear in logs or user-facing errors.
                console.error("[plaid] Newly linked Item could not be saved or disconnected.")
                throw new Error("Your connection couldn't be saved or disconnected. Please contact support before linking it again.")
            }
        }
        throw error
    }
    return data.item_id
}
