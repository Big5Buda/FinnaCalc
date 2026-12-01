import { describe, expect, it } from "vitest"
import { plaidTransferEvidence } from "../plaid-transfer-evidence"

const base: Parameters<typeof plaidTransferEvidence>[0] = {
    pending_transaction_id: "pending-transaction",
    personal_finance_category: { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER", confidence_level: "VERY_HIGH" },
    payment_meta: {
        by_order_of: null, payee: null, payer: null, payment_method: null, payment_processor: null,
        ppd_id: null, reason: null, reference_number: "Abcd-1234",
    },
    name: "Bank transfer",
}

describe("Plaid transfer evidence", () => {
    it("preserves the pending link and detailed evidence and uses an opaque, normalized reference", () => {
        const out = plaidTransferEvidence(base)
        expect(out).toMatchObject({
            pendingTransactionId: "pending-transaction", detailedCategory: "TRANSFER_OUT_ACCOUNT_TRANSFER", providerName: "Bank transfer",
        })
        expect(out.paymentReference).toMatch(/^[0-9a-f]{64}$/)
        expect(JSON.stringify(out)).not.toContain("Abcd-1234")
        expect(plaidTransferEvidence({ ...base, payment_meta: { ...base.payment_meta, reference_number: "  ABCD-1234 " } }).paymentReference)
            .toBe(out.paymentReference)
    })

    it("does not turn generic, absent or placeholder provider metadata into a match key", () => {
        for (const reference_number of [null, "123", "0000-0000", "NOTE-ONLY", "not a reference", "12341234!".repeat(30)]) {
            expect(plaidTransferEvidence({ ...base, payment_meta: { ...base.payment_meta, reference_number } }).paymentReference)
                .toBeUndefined()
        }
        expect(plaidTransferEvidence({ ...base, pending_transaction_id: null, personal_finance_category: null }))
            .toMatchObject({ pendingTransactionId: undefined, detailedCategory: undefined })
    })
})
