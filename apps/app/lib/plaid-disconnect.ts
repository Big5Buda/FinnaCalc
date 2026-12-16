import { getPlaidClient, plaidErrorCode } from "./plaid"
import { deleteItem, loadItems, type PlaidProduct } from "./plaid-items"

/** Plaid errors that mean "already gone", which is the state we wanted. */
export function itemAlreadyGone(error: unknown): boolean {
    const code = plaidErrorCode(error)
    return code === "ITEM_NOT_FOUND" || code === "INVALID_ACCESS_TOKEN"
}

/**
 * Removes the caller's Items of one product in this deployment's environment,
 * at Plaid first. Only a confirmed (or already-gone) removal deletes the
 * stored credential; a failed one keeps it, because it is the only way to
 * stop the Item being billed. Items linked after the snapshot are untouched.
 * The INVALID_ACCESS_TOKEN shortcut is safe only because every Item here was
 * stored in this deployment's environment and is called with its secret.
 */
export async function disconnectItems(userId: string, product: PlaidProduct, itemId: string | null) {
    const plaid = getPlaidClient()
    const items = await loadItems(userId, product)
    const targets = itemId ? items.filter((item) => item.itemId === itemId) : items
    let removed = 0
    const failures: string[] = []
    for (const item of targets) {
        try {
            await plaid.itemRemove({ access_token: item.accessToken })
        } catch (error) {
            if (!itemAlreadyGone(error)) {
                failures.push(item.institution || item.itemId)
                continue
            }
        }
        await deleteItem(userId, item.itemId)
        removed += 1
    }
    return { removed, failures, remaining: items.length - removed, targeted: targets.length }
}
