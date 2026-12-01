import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { reportKeys, reportSnapshot } from "@/lib/budget-reports"
import { savedAnswer } from "@/lib/finnabot-saved-answers"
import { POST as budget } from "@/app/api/budget-advisor/route"
import { POST as chat } from "@/app/api/chat/route"
import { POST as personalChat } from "@/app/api/personal-chat/route"

const mocks = vi.hoisted(() => ({
    claimReport: vi.fn(), finishReport: vi.fn(), prepareReport: vi.fn(), acceptReport: vi.fn(),
    generateText: vi.fn(), streamText: vi.fn(),
    auth: vi.fn(), paid: vi.fn(), record: vi.fn(),
}))
vi.mock("@/lib/budget-reports", async (load) => ({
    ...await load<typeof import("@/lib/budget-reports")>(),
    claimReport: mocks.claimReport, finishReport: mocks.finishReport,
    prepareReport: mocks.prepareReport, acceptReport: mocks.acceptReport,
}))
vi.mock("@/lib/supabase-auth", () => ({ verifiedAppUserId: mocks.auth }))
vi.mock("@/lib/paid-feature-access", () => ({ paidFeatureError: mocks.paid }))
vi.mock("@/lib/ai-transcript", () => ({
    recordTranscript: mocks.record, lastUserMessage: (messages: Array<{ content: string }>) => messages.at(-1)?.content,
}))
vi.mock("@ai-sdk/google", () => ({ google: vi.fn() }))
vi.mock("ai", () => ({ generateObject: vi.fn(), generateText: mocks.generateText, streamText: mocks.streamText }))

const snapshot = {
    budgetType: "personal", monthlyIncome: 10.03, monthlyExpenses: 2.01, monthlyNet: 8.02,
    savingsRatePct: 80.0, expenseByCategory: [], incomeByCategory: [], savingsGoals: [],
    totalSavedAcrossGoals: 0, emergencyFundMonthsCovered: 0, categoryChanges: [],
    lineItems: [{ name: "Salary", category: "Salary", type: "income", perMonth: 10.03 }],
    dataNotes: ["Current budget"],
}
const metadata = {
    context: "aa", trigger: "manual", requestId: "1b3ceb5a-c8cf-45ee-9254-9b416ac2dc21",
    timeZone: "America/Chicago",
}
const lease = "29a32880-6ba8-4d9b-8135-d5d4bc1e89c4"

function request(body: unknown, consent = true, signal?: AbortSignal) {
    return new Request("https://local.test/api", {
        method: "POST", body: JSON.stringify(body), signal,
        headers: consent ? { "X-FinnaCalc-AI-Consent": "google-adult-v1" } : {},
    })
}

beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "local-placeholder")
    mocks.auth.mockResolvedValue("own-account")
    mocks.paid.mockResolvedValue(new Response(null, { status: 403 }))
    mocks.claimReport.mockResolvedValue({ lease, result: { status: "claimed" } })
    mocks.finishReport.mockResolvedValue({
        status: "complete", answer: "Income is $10.03.", generatedAt: "2026-11-28T15:00:00Z",
        manualAvailable: false, firstFreeReport: false,
    })
    mocks.generateText.mockResolvedValue({ text: "Income is $10.03.", finishReason: "stop" })
    mocks.prepareReport.mockResolvedValue({ status: "prepared", lease, manualAvailable: true })
    mocks.acceptReport.mockResolvedValue({
        status: "complete", answer: "Income is $10.03.", generatedAt: "2026-11-28T15:00:00Z",
        manualAvailable: false, firstFreeReport: false, audit: { question: "Analyze my budget.", removed: [] },
    })
    mocks.streamText.mockReturnValue({
        textStream: (async function* () { yield "Model response." })(),
        finishReason: Promise.resolve("stop"),
    })
})
afterEach(() => vi.unstubAllEnvs())

describe("budget reports", () => {
    it("requires consent, an authenticated account and nonempty valid data before a claim", async () => {
        expect((await budget(request({ snapshot, report: metadata }, false))).status).toBe(403)
        mocks.auth.mockResolvedValueOnce(null)
        expect((await budget(request({ snapshot, report: metadata }))).status).toBe(401)
        expect((await budget(request({ snapshot: { ...snapshot, monthlyIncome: 0, monthlyExpenses: 0 } }))).status).toBe(400)
        expect((await budget(request({ snapshot, report: { ...metadata, trigger: "initial" } }))).status).toBe(400)
        expect(mocks.claimReport).not.toHaveBeenCalled()
        expect(mocks.generateText).not.toHaveBeenCalled()
    })

    it("uses verified budgeting access and gives free deep requests no lease", async () => {
        expect((await budget(request({ snapshot, report: metadata, depth: "deep", paid: true }))).status).toBe(403)
        expect(mocks.claimReport).not.toHaveBeenCalled()
        mocks.paid.mockResolvedValue(null)
        expect((await budget(request({ snapshot, report: metadata, depth: "deep" }))).status).toBe(200)
        expect(mocks.claimReport).toHaveBeenCalledWith("own-account", true, expect.anything(), "deep", metadata)
        expect(mocks.generateText).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 4500, maxRetries: 0 }))
    })

    it.each(["quick", "deep"])("keeps %s report allocations separate from selected-date surplus", async (depth) => {
        mocks.paid.mockResolvedValue(null)
        const selectedDates = {
            ...snapshot, monthlyIncome: 4250, monthlyExpenses: 3483, monthlyNet: 767,
            savingsRatePct: 400 / 4250 * 100,
            expenseByCategory: [{ category: "Savings", amount: 400, pctOfIncome: 400 / 4250 * 100 }],
            dataNotes: ["Fields cover selected dates, not a full month."],
        }
        expect((await budget(request({ snapshot: selectedDates, report: metadata, depth }))).status).toBe(200)
        const system = mocks.generateText.mock.calls[0][0].system
        expect(system).toContain("Do not treat positive net as savings")
        expect(system).toContain("only when the data supports that projection")
        expect(system).toContain(JSON.stringify(selectedDates.savingsRatePct))
        expect(system).toContain(selectedDates.dataNotes[0])
    })

    it("returns completed cached reports or a Plans code without calling Gemini", async () => {
        mocks.claimReport.mockResolvedValueOnce({
            lease: "unused", result: { status: "cached", answer: "Saved report", manualAvailable: true },
        }).mockResolvedValueOnce({ lease: "unused", result: { status: "spent", manualAvailable: false } })
        expect((await (await budget(request({ snapshot, report: metadata }))).json()).answer).toBe("Saved report")
        const denied = await budget(request({ snapshot, report: metadata }))
        expect(denied.status).toBe(403)
        expect((await denied.json()).code).toBe("budget_refresh_spent")
        expect(mocks.generateText).not.toHaveBeenCalled()
        expect(mocks.record).not.toHaveBeenCalled()
    })

    it("releases partial, failed and canceled reports and records only accepted generation", async () => {
        mocks.generateText.mockResolvedValueOnce({ text: "Truncated report", finishReason: "length" })
        expect((await budget(request({ snapshot, report: metadata }))).status).toBe(502)
        expect(mocks.finishReport).toHaveBeenLastCalledWith("own-account", lease, null)
        const cancellation = new AbortController()
        mocks.generateText.mockImplementationOnce(async () => {
            cancellation.abort()
            return { text: "Would have finished", finishReason: "stop" }
        })
        expect((await budget(request({ snapshot, report: metadata }, true, cancellation.signal))).status).toBe(499)
        expect(mocks.finishReport).toHaveBeenLastCalledWith("own-account", lease, null)
        expect(mocks.record).not.toHaveBeenCalled()
        const result = await budget(request({ snapshot, report: metadata }))
        expect(result.status).toBe(200)
        expect(mocks.prepareReport).toHaveBeenCalledWith("own-account", lease, "Income is $10.03.", expect.anything())
        expect(await result.json()).toEqual({ status: "prepared", lease, manualAvailable: true })
        expect(mocks.record).not.toHaveBeenCalled()
        const confirmed = await budget(request({ confirmation: { lease, requestId: metadata.requestId } }))
        expect(await confirmed.json()).toMatchObject({ status: "complete", manualAvailable: false })
        expect(mocks.acceptReport).toHaveBeenCalledWith("own-account", lease, metadata.requestId, false)
        expect(mocks.generateText).toHaveBeenCalledTimes(3)
        expect(mocks.record).toHaveBeenCalledOnce()
    })

    it("releases a failed initial run and preserves the extra refresh after a competing manual retry", async () => {
        const opening = { ...metadata, trigger: "open" }
        const retry = { ...metadata, requestId: "ad15c2dd-2ea8-4ddf-8229-3c15af14d40d" }
        mocks.generateText.mockRejectedValueOnce(new Error("Provider failure"))
        expect((await budget(request({ snapshot, report: opening }))).status).toBe(502)
        expect(mocks.finishReport).toHaveBeenCalledWith("own-account", lease, null)
        expect(mocks.prepareReport).not.toHaveBeenCalled()
        expect(mocks.record).not.toHaveBeenCalled()
        mocks.claimReport.mockResolvedValueOnce({ lease, result: { status: "claimed" } })
            .mockResolvedValueOnce({ lease: "unused", result: { status: "busy", manualAvailable: true } })
        const [prepared, competingOpen] = await Promise.all([
            budget(request({ snapshot, report: retry })),
            budget(request({ snapshot, report: opening })),
        ])
        expect(prepared.status).toBe(200)
        expect(await prepared.json()).toEqual({ status: "prepared", lease, manualAvailable: true })
        expect(competingOpen.status).toBe(409)
        expect((await competingOpen.json()).code).toBe("budget_report_in_progress")
        expect(mocks.claimReport).toHaveBeenNthCalledWith(2, "own-account", false, expect.anything(), "quick", retry)
        expect(mocks.generateText).toHaveBeenCalledTimes(2)
        expect(mocks.prepareReport).toHaveBeenCalledOnce()
        mocks.acceptReport.mockResolvedValueOnce({
            status: "complete", answer: "Initial report.", generatedAt: "2026-11-28T15:00:00Z",
            manualAvailable: true, firstFreeReport: true,
            audit: { question: "Analyze my budget.", removed: [] },
        })
        const accepted = await budget(request({ confirmation: { lease, requestId: retry.requestId } }))
        expect(await accepted.json()).toMatchObject({
            status: "complete", answer: "Initial report.", manualAvailable: true, firstFreeReport: true,
        })
        expect(mocks.record).toHaveBeenCalledOnce()
    })

    it("defers automatic reports for both tiers without a Gemini call", async () => {
        const automatic = { ...metadata, trigger: "open" }
        mocks.claimReport.mockResolvedValue({
            lease: "unused", result: { status: "deferred", manualAvailable: false, observationUpdated: true },
        })
        for (const paid of [false, true]) {
            if (paid) mocks.paid.mockResolvedValueOnce(null)
            const response = await budget(request({ snapshot, report: automatic }))
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({ status: "deferred", observationUpdated: true })
            expect(mocks.claimReport).toHaveBeenLastCalledWith("own-account", paid, expect.anything(), "quick", automatic)
        }
        expect(mocks.generateText).not.toHaveBeenCalled()
    })

    it("returns a subscription change for a prepared report without auditing or regenerating", async () => {
        mocks.acceptReport.mockResolvedValueOnce({ status: "entitlement_changed" })
        const response = await budget(request({ confirmation: { lease, requestId: metadata.requestId } }))
        expect(response.status).toBe(409)
        expect((await response.json()).error).toContain("Your subscription changed")
        expect(mocks.generateText).not.toHaveBeenCalled()
        expect(mocks.record).not.toHaveBeenCalled()
    })

    it("uses exact request keys, with a separately dated weekly eligibility fingerprint", () => {
        const normalized = reportSnapshot.parse(snapshot)
        const key = reportKeys(normalized, "quick", metadata.context)
        expect(reportKeys(reportSnapshot.parse({ ...snapshot }), "quick", metadata.context)).toEqual(key)
        expect(reportKeys(normalized, "deep", metadata.context).cacheKey).not.toBe(key.cacheKey)
        expect(reportKeys(normalized, "quick", "bb").cacheKey).not.toBe(key.cacheKey)
        expect(reportKeys({ ...normalized, monthlyIncome: 10.04 }, "quick", "aa").budgetHash).not.toBe(key.budgetHash)
        const timeOnly = reportKeys({ ...normalized, dataNotes: ["Another day"] }, "quick", "aa")
        expect(timeOnly.cacheKey).not.toBe(key.cacheKey)
        expect(timeOnly.budgetHash).toBe(key.budgetHash)
        const paidDetails = reportKeys({ ...normalized, totalSavedAcrossGoals: 100 }, "quick", "aa")
        expect(paidDetails.budgetHash).toBe(key.budgetHash)
        expect(paidDetails.cacheKey).not.toBe(key.cacheKey)
    })
})

describe("FinnaBot saved answers", () => {
    const turn = (content: string) => ({ role: "user" as const, content })
    it("matches standalone reviewed paraphrases without access to Gemini and records their source", async () => {
        vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "")
        const result = await chat(request({ messages: [turn("Please where do I find Budget History?")] }))
        expect(await result.text()).toContain("Budgeting → History")
        expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
            userId: "own-account", model: "saved-answer", finishReason: "saved_answer:history",
        }))
        expect(mocks.streamText).not.toHaveBeenCalled()
        expect(savedAnswer([turn("WHAT’S AN ETF?!")], 1, false)?.id).toBe("etf")
        expect(savedAnswer([turn("Explain compound interest, please.")], 1, false)?.id).toBe("compound-interest")
        expect((await chat(request({ messages: [turn("What is an ETF?")] }, false))).status).toBe(403)
    })

    it("defers personal, negated, mixed, figure-based, contextual and current questions to Gemini", async () => {
        for (const value of [
            "Can you analyze my budget?", "Where is my budget and how much can I save?",
            "What is an ETF if I have $700?", "I don't want to know what an ETF is",
            "What are current savings rates?", "What is today's capital gains tax rate?",
            "Should I sell my portfolio?", "Don't tell me where the watchlist is",
        ]) expect(savedAnswer([turn(value)], 1, false), value).toBeUndefined()
        const messages = [turn("My portfolio question"), { role: "assistant", content: "Prior answer" }, turn("What is an ETF?")]
        const result = await personalChat(request({ messages, personalContext: { requested: ["investing"] } }))
        expect(await result.text()).toBe("Model response.")
        expect(mocks.streamText).toHaveBeenCalledOnce()
        expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ model: "gemini-3.5-flash" }))
        expect(savedAnswer([turn("What is an ETF?")], 2, false)).toBeUndefined()
        expect(savedAnswer([turn("What is an ETF?")], 1, true)).toBeUndefined()
    })
})
