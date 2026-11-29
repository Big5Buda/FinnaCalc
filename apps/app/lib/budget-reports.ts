import { createHash, randomUUID } from "node:crypto"
import { createClient } from "@supabase/supabase-js"
import { z } from "zod"
import type { Removal } from "./advice-guard"

const currency = z.number().finite()
const label = z.string().max(2048)
const goal = z.object({
    name: label, target: currency, saved: currency, monthlyContribution: currency,
    targetDate: label, pctComplete: currency,
})
const debtGoal = z.object({
    name: label, target: currency, recorded: currency, basis: z.enum(["principal reduction", "balance reduction", "payments"]),
    targetDate: label,
})

export const reportSnapshot = z.object({
    budgetType: z.enum(["personal", "business"]),
    monthlyIncome: currency.nonnegative(), monthlyExpenses: currency.nonnegative(),
    monthlyNet: currency, savingsRatePct: currency,
    expenseByCategory: z.array(z.object({ category: label, amount: currency, pctOfIncome: currency.nullish() })).max(250),
    incomeByCategory: z.array(z.object({ source: label, amount: currency })).max(250),
    savingsGoals: z.array(goal).max(100),
    debtGoals: z.array(debtGoal).max(100).optional(),
    totalSavedAcrossGoals: currency, emergencyFundMonthsCovered: currency,
    categoryChanges: z.array(z.object({
        category: label, currentPerMonth: currency, previousPerMonth: currency, pctChange: currency, comparedTo: label,
    })).max(20),
    lineItems: z.array(z.object({ name: label, category: label, type: z.enum(["income", "expense"]), perMonth: currency })).max(40),
    dataNotes: z.array(label).max(30),
}).refine((snapshot) => (snapshot.monthlyIncome > 0 || snapshot.monthlyExpenses > 0)
    && snapshot.lineItems.some((line) => line.perMonth > 0), "A nonempty budget is required.")

export const reportMetadata = z.object({
    trigger: z.enum(["open", "manual"]),
    context: z.string().regex(/^[a-f0-9]{1,64}$/),
    requestId: z.string().uuid(),
    timeZone: z.string().max(80),
}).strict()
export const reportConfirmation = z.object({
    lease: z.string().uuid(), requestId: z.string().uuid(),
}).strict()

export type Snapshot = z.infer<typeof reportSnapshot>
export type ReportMetadata = z.infer<typeof reportMetadata>
export type Depth = "quick" | "deep"

type Denied = { status: "spent" | "busy" | "deferred"; manualAvailable: boolean; observationUpdated?: boolean }
export type Report = {
    status: "complete" | "cached"
    answer: string
    generatedAt: string
    firstFreeReport: boolean
    manualAvailable: boolean
}
type Prepared = { status: "prepared"; lease: string; manualAvailable: boolean }
type Audit = { question: string; removed: Removal[] }
type Claim = { status: "claimed" } | Report | Denied | Prepared

function canonical(value: unknown): string {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
    if (value !== null && typeof value === "object") {
        const object = value as Record<string, unknown>
        return "{" + Object.keys(object).sort().map((key) => JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}"
    }
    return JSON.stringify(value)
}

function digest(value: unknown) {
    return createHash("sha256").update(canonical(value)).digest("hex")
}

export function reportKeys(snapshot: Snapshot, depth: Depth, context: string) {
    // The automatic schedule follows budget measurements, independently of
    // dates, notes and paid goal visibility. Exact reuse includes the full snapshot.
    const { budgetType, monthlyIncome, monthlyExpenses, expenseByCategory, incomeByCategory, lineItems } = snapshot
    return {
        budgetHash: digest({ budgetType, monthlyIncome, monthlyExpenses, expenseByCategory, incomeByCategory, lineItems }),
        cacheKey: digest({ prompt: "budget-report-v1", model: "gemini-3.5-flash", depth, context, snapshot }),
    }
}

function store() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) throw new Error("Missing budget-report storage credentials")
    return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
}

export async function claimReport(userId: string, paid: boolean, snapshot: Snapshot, depth: Depth, metadata?: ReportMetadata) {
    const lease = randomUUID()
    const { budgetHash, cacheKey } = reportKeys(snapshot, depth, metadata?.context ?? "legacy")
    const { data, error } = await store().rpc("claim_budget_report", {
        p_user: userId, p_lease: lease, p_request: metadata?.requestId ?? randomUUID(),
        p_key: cacheKey, p_budget_hash: budgetHash, p_depth: depth,
        p_trigger: metadata?.trigger ?? "legacy", p_timezone: metadata?.timeZone ?? "UTC", p_paid: paid,
        p_context: metadata?.context ?? "legacy",
    })
    if (error || !data?.status) throw new Error("Budget report claim failed")
    return { lease, result: data as Claim }
}

export async function finishReport(userId: string, lease: string, answer: string | null) {
    const { data, error } = await store().rpc("finish_budget_report", {
        p_user: userId, p_lease: lease, p_answer: answer,
    })
    if (error || !data?.status) throw new Error("Budget report completion failed")
    return data as Report | { status: "expired" | "released" | "entitlement_changed" }
}

export async function prepareReport(userId: string, lease: string, answer: string, audit: Audit) {
    const { data, error } = await store().rpc("prepare_budget_report", {
        p_user: userId, p_lease: lease, p_answer: answer, p_audit: audit,
    })
    if (error || !data?.status) throw new Error("Budget report preparation failed")
    return data as Prepared | { status: "expired" }
}

export async function acceptReport(userId: string, lease: string, requestId: string, paid: boolean) {
    const { data, error } = await store().rpc("accept_budget_report", {
        p_user: userId, p_lease: lease, p_request: requestId, p_paid: paid,
    })
    if (error || !data?.status) throw new Error("Budget report acceptance failed")
    return data as (Report & { audit?: Audit }) | { status: "expired" | "entitlement_changed" }
}

export function reportQuestion(snapshot: Snapshot, depth: Depth): string {
    const opening = depth === "deep"
        ? "Give me a full, deep analysis of my budget with your best personalized recommendations."
        : "Give me a quick, concise summary of my budget with the top quick wins."
    if (snapshot.monthlyNet > 0) return opening
        + " Explain zero-based budgeting and suggest specific ways I could assign the remaining amount, considering my goals, debt payments and emergency cushion where known. Rank them and make clear that I choose."
    if (snapshot.monthlyNet < 0) return opening
        + " Start with closing my budget gap using the largest spending lines I could realistically move."
    return opening
}
