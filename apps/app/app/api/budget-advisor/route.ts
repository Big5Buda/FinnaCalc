import { paidFeatureError } from "@/lib/paid-feature-access"
import { generateObject, generateText } from "ai"
import { google } from "@ai-sdk/google"
import { z } from "zod"
import { REMOVED_NOTE, SECURITIES_FENCE, screenText, type Removal } from "@/lib/advice-guard"
import { recordTranscript } from "@/lib/ai-transcript"
import { verifiedAppUserId } from "@/lib/supabase-auth"
import { requireAIConsentHeader } from "@/lib/ai-consent"

import { acceptReport, claimReport, finishReport, prepareReport, reportConfirmation, reportMetadata, reportQuestion, reportSnapshot, type Report } from "@/lib/budget-reports"

export const maxDuration = 90
const MODEL = "gemini-3.5-flash"

const BASE_PROMPT = `You are FinnaCalc's budget analysis assistant. You explain a household budget clearly, in plain English, and you are given a user's recorded budget data to do it with. You are not a financial adviser and FinnaCalc is not a registered investment adviser: you review how money is coming in and going out, and you stay off the question of what to invest it in.

Non-negotiable rules:
- Ground EVERY observation in the user's specific numbers and percentages. Quote their actual dollar figures.
- Quantify the impact in the period supported by the provided data. The snapshot can represent selected bank dates rather than a complete month. Use the units and coverage described in dataNotes. Give monthly or yearly figures only when the data supports that projection.
- Prioritize ruthlessly: lead with the highest-impact opportunities first.
- Use established frameworks where they fit (50/30/20, 3–6 month emergency fund, high-interest-debt avalanche, pay-yourself-first, sinking funds) but adapt them to THIS person — never give generic boilerplate.
- Be concrete and actionable: exact amounts to reallocate and specific next steps, not vague encouragement.
- Tone: sharp, warm, and respectful. No filler, no hedging, no condescension.
- If the data looks incomplete (e.g., no expenses entered, income is 0), say so plainly and tell them what to add for a better analysis.
- Savings allocations are the amounts categorized as Savings or Retirement. Unassigned income, tracked goal progress and planned contributions are separate. Do not treat positive net as savings or add it to savingsRatePct.
- Debt goals are separate from savings. Payment totals can include interest and fees. A reported change in balance reflects net balance movement and does not establish how much of any payment went to principal.
- Format in clean Markdown. Bold the key dollar figures and percentages. Never invent numbers that aren't derivable from the provided data.
- SCOPE: this is a budgeting conversation. Where money should be invested — which securities, funds, accounts or asset classes — is outside it. If the budget shows a surplus, you may note the surplus and what the user's own goals say about it; you do not say what to buy with it.

${SECURITIES_FENCE}`

const QUICK_FORMAT = `

OUTPUT — keep it SHORT (a quick read, roughly 120–180 words):
- One bold one-sentence headline verdict.
- 3–5 "- " bullet points covering the highest-impact takeaways and quick wins, each with a concrete dollar figure.
- No long multi-section essay, no headings.
- Do not add a closing disclaimer; the app prints its own notice under the report.`

const DEEP_FORMAT = `

OUTPUT — a COMPREHENSIVE deep analysis:
- Start with a single bold one-sentence headline verdict.
- Then sections with "## " headings (e.g., What's working, Biggest opportunities, Spending breakdown, Emergency & safety net, Goals, Action plan).
- Short paragraphs and "- " bullet points.
- End with a numbered, prioritized "## Your next 3 moves".
- Do not add a closing disclaimer; the app prints its own notice under the report.`

type IncomingFinding = { id?: unknown; title?: unknown; detail?: unknown; status?: unknown }

// The Health-report page's per-finding fix copy (23c). One non-streamed call
// returns a JSON map of finding id → 1–2 sentence fix, so each finding row can
// show AI-written copy instead of one undifferentiated analysis blob.
const FIXES_PROMPT = `For EACH finding below, write the "fix" copy: 1–2 sentences, grounded in the user's actual numbers from the budget JSON, quantified in dollars per month where possible, telling them exactly what to do about THAT finding. For findings whose status is "good", write one sentence of specific reinforcement (what they're doing right, with their number) — no manufactured advice. Bold the key figures with **…**. Return one fix per finding id, nothing else.`

async function findingFixes(snapshot: unknown, rawFindings: IncomingFinding[], userId: string | null) {
    const findings = rawFindings
        .filter(
            (f): f is { id: string; title: string; detail: string; status: string } =>
                typeof f?.id === "string" && typeof f?.title === "string" &&
                typeof f?.detail === "string" && typeof f?.status === "string"
        )
        .slice(0, 12)
    if (findings.length === 0) {
        return new Response("No valid findings provided.", { status: 400 })
    }

    const { object } = await generateObject({
        model: google(MODEL),
        schema: z.object({
            fixes: z.array(z.object({
                id: z.string().describe("the finding id, copied exactly"),
                fix: z.string().describe("the 1–2 sentence fix copy for that finding"),
            })),
        }),
        system: `${BASE_PROMPT}\n\n${FIXES_PROMPT}\n\n=== THE USER'S CURRENT MONTHLY BUDGET (JSON) ===\n${JSON.stringify(snapshot)}`,
        prompt: `Findings:\n${findings.map((f) => `- id: ${f.id} · ${f.title} — ${f.detail} (status: ${f.status})`).join("\n")}`,
        temperature: 0.4,
    })

    // Only echo fixes for ids that were actually asked about — and screen
    // each one. This is model copy rendered straight into a finding row, and
    // it was the one model-output path in the app nothing inspected.
    const asked = new Set(findings.map((f) => f.id))
    const removed: Removal[] = []
    const fixes = object.fixes
        .filter((f) => asked.has(f.id))
        .map((f) => {
            const screened = screenText(f.fix, "budget")
            for (const r of screened.removed) {
                console.warn("[/api/budget-advisor] advice-guard removed (fix)", r.rule)
            }
            removed.push(...screened.removed)
            return { id: f.id, fix: screened.text }
        })
    // Recorded like any other answer. The findings are the question; the
    // structured snapshot is sent to Google but not stored separately;
    // findings and generated answers can contain its financial details.
    await recordTranscript({
        userId,
        route: "budget-fixes",
        surface: "budget_analysis",
        turnCount: 1,
        question: findings.map((f) => `${f.id}: ${f.title} — ${f.detail} (${f.status})`).join("\n"),
        answer: JSON.stringify(fixes),
        removed,
        model: MODEL,
    })
    return Response.json({ fixes })
}

export async function POST(req: Request) {
    const consentError = requireAIConsentHeader(req)
    if (consentError) return consentError
    let body: {
        snapshot?: unknown
        report?: unknown
        confirmation?: unknown
        depth?: string
        findings?: IncomingFinding[]
    }
    try {
        const raw = await req.text()
        if (raw.length > 256_000) return problem("The budget report request is too large.", 413)
        body = JSON.parse(raw)
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid body")
    } catch {
        return new Response("Invalid request body.", { status: 400 })
    }

    const userId = await verifiedAppUserId(req)
    if (!userId) return problem("Sign in to generate a budget report.", 401)
    const access = await paidFeatureError(userId, "budgeting", req.headers)
    const paid = access === null
    if (access && (access.status !== 403 || body.depth === "deep" || Array.isArray(body.findings))) return access
    const entitlementChanged = () => problem("Your subscription changed while this report was running. Tap Refresh to try again.", 409)
    if (body.confirmation !== undefined) {
        const confirmation = reportConfirmation.safeParse(body.confirmation)
        if (!confirmation.success) return problem("Invalid report confirmation.", 400)
        try {
            req.signal.throwIfAborted()
            const accepted = await acceptReport(userId, confirmation.data.lease, confirmation.data.requestId, paid)
            if (accepted.status === "entitlement_changed") {
                return entitlementChanged()
            }
            if ("answer" in accepted) {
                if (accepted.audit) await auditReport(userId, accepted.answer, accepted.audit)
                const { audit, ...result } = accepted
                return reportResponse(result, true)
            }
            return problem("The report expired. Try again.", 409)
        } catch {
            return problem("Could not confirm the report. Try again later.", 503)
        }
    }

    const snapshot = reportSnapshot.safeParse(body.snapshot)
    if (!snapshot.success) return problem("Add income or expenses before generating a report.", 400)
    if (Array.isArray(body.findings)) {
        if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) return problem("Budget advisor is temporarily unavailable.", 503)
        try {
            return await findingFixes(snapshot.data, body.findings, userId)
        } catch {
            return problem("Could not generate findings. Try again later.", 502)
        }
    }

    const metadata = body.report === undefined ? undefined : reportMetadata.safeParse(body.report)
    if (metadata && !metadata.success) return problem("Invalid budget report request.", 400)
    const depth = body.depth === "deep" ? "deep" : "quick"
    const question = reportQuestion(snapshot.data, depth)
    let lease: string | undefined
    let completed = false
    try {
        req.signal.throwIfAborted()
        const claim = await claimReport(userId, paid, snapshot.data, depth, metadata?.data)
        switch (claim.result.status) {
        case "cached": return reportResponse(claim.result, metadata !== undefined)
        case "prepared": return Response.json(claim.result, { headers: noStore })
        case "spent": return problem("Your extra free refresh is no longer available.", 403, "budget_refresh_spent")
        case "busy": return problem("A budget report is already running. Try again in a moment.", 409, "budget_report_in_progress")
        case "deferred":
            if (metadata) return Response.json(claim.result, { headers: noStore })
            return problem("Your report updates on Sunday if your budget has changed.", 409)
        case "complete": return reportResponse(claim.result, metadata !== undefined)
        case "claimed": lease = claim.lease
        }

        if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) return problem("Budget advisor is temporarily unavailable.", 503)
        const result = await generateText({
            model: google(MODEL),
            system: `${BASE_PROMPT}${depth === "deep" ? DEEP_FORMAT : QUICK_FORMAT}

=== CURRENT BUDGET DATA (JSON) ===
${JSON.stringify(snapshot.data)}`,
            prompt: question,
            temperature: 0.6,
            maxOutputTokens: depth === "deep" ? 4500 : 1200,
            maxRetries: 0,
            abortSignal: AbortSignal.any([req.signal, AbortSignal.timeout(75_000)]),
        })
        if (result.finishReason !== "stop" || !result.text.trim()) {
            return problem("The report did not finish. Try again later.", 502)
        }
        const screened = screenText(result.text, "budget")
        if (!screened.text.trim() || screened.text.trim() === REMOVED_NOTE.trim()) {
            return problem("The report did not finish. Try again later.", 502)
        }
        req.signal.throwIfAborted()
        if (metadata) {
            const pending = await prepareReport(userId, lease, screened.text, { question, removed: screened.removed })
            if (pending.status !== "prepared") return problem("The report expired. Try again.", 409)
            // Return an opaque lease only. The native caller must accept before
            // receiving the report or using the one free manual refresh.
            completed = true
            return Response.json(pending, { headers: noStore })
        }
        const stored = await finishReport(userId, lease, screened.text)
        if (stored.status === "entitlement_changed") return entitlementChanged()
        if (stored.status !== "complete") return problem("The report expired. Try again.", 409)
        completed = true
        await auditReport(userId, screened.text, { question, removed: screened.removed })
        return reportResponse(stored, metadata !== undefined)
    } catch {
        if (req.signal.aborted) return problem("The report was canceled.", 499)
        // Storage and model failures fail closed. Never return partial output.
        return problem("Could not update the report. Try again later.", lease ? 502 : 503)
    } finally {
        if (lease && !completed) await finishReport(userId, lease, null).catch(() => undefined)
    }
}

const noStore = { "Cache-Control": "no-store" }

function problem(error: string, status: number, code?: string) {
    return Response.json({ error, code }, { status, headers: noStore })
}

function reportResponse(result: Report, json: boolean) {
    if (json) return Response.json(result, { headers: noStore })
    return new Response(result.answer, { headers: { ...noStore, "Content-Type": "text/plain; charset=utf-8" } })
}

async function auditReport(userId: string, answer: string, audit: { question: string; removed: Removal[] }) {
    await recordTranscript({
        userId, route: "budget-advisor", surface: "budget_analysis", turnCount: 1,
        question: audit.question, answer, removed: audit.removed, model: MODEL, finishReason: "stop",
    })
}
