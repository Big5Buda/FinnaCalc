import { createHash } from "node:crypto"
import type { Transaction } from "plaid"

type TransferFields = Pick<Transaction, "pending_transaction_id" | "personal_finance_category" | "payment_meta" | "name">

export function plaidTransferEvidence(transaction: TransferFields) {
    const reference = transaction.payment_meta?.reference_number?.trim().toUpperCase()
    // Drop generic/placeholder values. Export an opaque equality token so
    // the client can compare both sides without storing raw bank references.
    const trustedFormat = reference && /^[A-Z0-9-]{8,100}$/.test(reference) && /\d/.test(reference)
        && new Set(reference.replaceAll("-", "")).size >= 4
    return {
        pendingTransactionId: transaction.pending_transaction_id ?? undefined,
        detailedCategory: transaction.personal_finance_category?.detailed ?? undefined,
        paymentReference: trustedFormat ? createHash("sha256").update(reference).digest("hex") : undefined,
        providerName: transaction.name || undefined,
    }
}
