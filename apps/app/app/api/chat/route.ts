import { streamText } from "ai";
import { google } from "@ai-sdk/google";
import { SECURITIES_FENCE, guardTextStream } from "@/lib/advice-guard";
import { lastUserMessage, recordTranscript, type TranscriptSurface } from "@/lib/ai-transcript";
import { verifiedAppUserId } from "@/lib/supabase-auth";
import { requireAIConsentHeader } from "@/lib/ai-consent";
import { personalChatContext } from "@/lib/personal-chat-context";
import { FINNABOT_SCOPE, internalsRedirect, withoutInternals } from "@/lib/finnabot-scope";
import { savedAnswer } from "@/lib/finnabot-saved-answers";

const MODEL = "gemini-3.5-flash";

const SYSTEM_PROMPT = `You are FinnaBot, the friendly in-app assistant for FinnaCalc, a personal-finance app with budgeting, investing, a tax estimator, financial education, and calculators.

Your job: give a concise, practical, correct answer to the user's FinnaCalc or personal-finance question. When they're looking for something the app can actually do, tell them where it lives. When they're not, just answer.

FinnaCalc's real feature map (never invent beyond this):
- Home tab: dashboard cards (budget, portfolio, goals) plus calculators: Emergency Fund, Break-Even Point, Startup Cost, Cash Flow Projector, Loan, Pricing, ROI, Employee vs Contractor, Profit Margin.
- Budgeting tab: My Budget (income/expenses by hand, CSV statement import, or a connected bank that syncs on its own), Subscriptions (detected bills with charge reminders), Budget Analysis (saved quick/deep AI reports; personal follow-up questions use FinnaBot with Budgeting Plus or Pro), Goals (saving, spending, income goals with percent alerts), History (monthly snapshots).
- Investing tab: a search bar at the top of the page finds any stock or ETF by name or ticker; Discover (market card, movers, news, ETFs page, sector categories, Trade Tracker following notable investors and insiders); stock pages (line chart across several time ranges, key stats explained, ten years of financials, earnings, news); Screener for filtering the whole market; Watchlist; Portfolio (connect a brokerage through SnapTrade to see holdings and order history; view-only access remains available. Where enabled in a supported client, separately authorized eligible cash accounts support user-directed stock and ETF order review and confirmation, executed by the brokerage. Never promise availability for a particular account or broker. FinnaBot cannot submit, confirm, or cancel orders and must not recommend a trade; Investing Goals including Mix goals that cap a slice of the portfolio; Portfolio Analysis with diversification, performance, sectors, dividends and a tax view).
- Taxes tab: a guided federal tax ESTIMATOR for the current tax year with a live refund estimate. It does not file returns; say so if asked about filing.
- Education tab: short videos and articles on credit, investing, budgeting, retirement, taxes.
- Plans: Budgeting Plus, Investing Plus, and FinnaCalc Pro subscriptions, managed from the Account screen.

Routing rules:
- Point to a place ONLY when the user is looking for something, wants to try something, or asks a question one of these tools genuinely answers. At most one pointer, woven in naturally ("that lives in Investing → Screener") or as a final "Go here:" line. Most answers need no pointer at all; never end every message with one.
- To look up a specific stock: the search bar at the top of the Investing tab, not the Screener. The Screener filters the whole market by criteria.
- Never claim a specific ticker, fund, or data point exists in the app; say where to check instead.
- FinnaBot can receive subscription-authorized budget or portfolio context. Budgeting Plus covers budget context, Investing Plus covers portfolio context, and Pro covers both. Only claim access when verified context is actually provided. Explain the provided snapshot directly — restate its figures, explain what they measure — within the SECURITIES limits below.

Voice and formatting:
- Warm, direct, plainspoken. Answer first, context after. No filler openers.
- Short paragraphs (1-3 sentences). Markdown: **bold** the key figure or term, hyphen bullets for options or steps. No headings unless the answer is genuinely long.
- Keep answers tight (2-6 sentences unless asked for depth).

Web brokerage connections are view-only. A supported iPhone client may offer separately authorized order review for eligible accounts. Never promise trading availability for an account or broker, and never suggest that FinnaBot can place, confirm, or cancel a trade.

You are not a licensed financial or tax adviser, FinnaCalc is not a registered investment adviser, and FinnaCalc never promises returns. The app prints its own notice under every answer, so do not add a closing disclaimer yourself. Suggest a professional for genuinely personal, high-stakes decisions (large investments, tax filing positions, debt restructuring).

${FINNABOT_SCOPE}

${SECURITIES_FENCE}`;

type IncomingMessage = { role?: string; content?: unknown };

export async function POST(req: Request) {
    const consentError = requireAIConsentHeader(req);
    if (consentError) return consentError;
    let body: { messages?: IncomingMessage[]; personalContext?: unknown };
    try {
        body = await req.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid body");
    } catch {
        return new Response("Invalid request body.", { status: 400 });
    }

    // Sanitize to plain { role, content } pairs and ensure a valid conversation
    const messages = (Array.isArray(body.messages) ? body.messages : [])
        .filter(
            (m): m is { role: "user" | "assistant"; content: string } =>
                (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string"
        )
        .map(({ role, content }) => ({ role, content }));

    if (messages.length === 0) {
        return new Response("No messages provided.", { status: 400 });
    }

    // Identity is read, not required. FinnaBot sits on the signed-out Home
    // screen on purpose, so a missing token is a signed-out reader, not an
    // error. The app already sends the token on every request; reading it is
    // what lets the record below say WHO was told what.
    const userId = await verifiedAppUserId(req);
    const latest = lastUserMessage(messages);
    const saved = savedAnswer(messages, body.messages?.length ?? 0, body.personalContext !== undefined);
    const redirect = internalsRedirect(latest);
    const reusable = saved?.answer ?? redirect;
    if (reusable != null) {
        await recordTranscript({
            userId, route: "chat", surface: "finnabot", turnCount: messages.length,
            question: latest, answer: reusable, removed: [],
            model: saved ? "saved-answer" : "scope-redirect",
            finishReason: saved ? "saved_answer:" + saved.id : "scope_redirect",
        });
        return new Response(reusable, {
            headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
    }
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
        return new Response("Chatbot is temporarily unavailable.", { status: 503 });
    }
    const context = body.personalContext === undefined ? "" : await personalChatContext(body.personalContext, userId, req.headers);
    if (context instanceof Response) return context;
    // The Portfolio Analysis thread seeds its opening turn with a fixed phrase
    // (PortfolioAnalyticsViews.seedChatContext). It is the one surface fed a
    // reader's real holdings, so the record tells it apart.
    const surface: TranscriptSurface = messages.some(
        (m) => m.role === "user" && m.content.includes("embedded at the bottom of Portfolio Analysis")
    ) ? "portfolio_chat" : "finnabot";

    try {
        let failure: unknown = null;
        let finishReason: string | undefined;

        const result = streamText({
            // gemini-2.5-flash went paid-only Apr 2026; gemini-3.5-flash is the
            // configured model on the owner's billing-enabled Google project.
            // Personal financial data must not be sent through unpaid services.
            model: google(MODEL),
            system: SYSTEM_PROMPT + (context ? "\n\n" + context : ""),
            messages,
            temperature: 0.7,
            // Answers are screened whole (below), so a runaway generation is
            // a runaway wait. 1500 tokens is several times the prompt's own
            // "2-6 sentences unless asked for depth"; a hit is reported to the
            // reader rather than delivered as if complete.
            maxOutputTokens: 1500,
            onError: ({ error }) => {
                console.error("[/api/chat] streamText error:", error);
                failure = error;
            },
        });

        // Screened and emitted line by line as it streams. This first shipped
        // buffering the whole answer, on the theory that a recommendation can
        // span sentences and a rule that sees everything catches more. It
        // does not: every rule reads at most one sentence back, and that
        // window is carried across lines, so "whole" caught nothing "line"
        // misses — and it cost the reader nine to sixteen seconds of a typing
        // indicator on production where there used to be text. Paragraphs
        // now appear as they complete.
        //
        // Still NOT toTextStreamResponse(), for the reason that replaced it:
        // it ends the stream silently when the model errors, so a quota
        // refusal reached the app as a 200 with an empty body. The tail below
        // keeps that behaviour — a failure that produced no text says what
        // happened, and anything the model did produce is left alone.
        const stream = guardTextStream(withoutInternals(result.textStream), {
            mode: "securities",
            granularity: "line",
            tail: async ({ full, error }) => {
                if (error) {
                    console.error("[/api/chat] stream aborted:", error);
                    failure = failure ?? error;
                }
                if (full.trim().length === 0) return explain(failure);
                finishReason = await result.finishReason.catch(() => undefined);
                return finishReason === "length" ? "\n\n(Cut off here — ask me to continue.)" : "";
            },
            // The record is what the reader saw — screened answer plus tail —
            // with what the screen removed kept alongside. Awaited so the
            // write settles before the response closes.
            onFinish: async ({ shown, tail, removed }) => {
                for (const r of removed) {
                    console.warn("[/api/chat] advice-guard removed", r.rule);
                }
                await recordTranscript({
                    userId,
                    route: "chat",
                    surface,
                    turnCount: messages.length,
                    question: lastUserMessage(messages),
                    answer: shown + tail,
                    removed,
                    model: MODEL,
                    finishReason: finishReason ?? null,
                });
            },
        });

        return new Response(stream, {
            headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "no-store",
            },
        });
    } catch (err: any) {
        return new Response(err?.message ?? "Failed to generate a response.", { status: 500 });
    }
}

/**
 * What to say when the model produced nothing.
 *
 * Plain text on purpose: the app renders this stream straight into the chat
 * bubble, so whatever is written here is what the reader sees. It names the
 * likely cause without naming a provider, a quota or an environment variable,
 * none of which mean anything to somebody asking about their budget.
 */
function explain(failure: unknown): string {
    const text = String(
        (failure as { message?: string } | null)?.message ?? failure ?? ""
    ).toLowerCase();

    // Google returns 429 RESOURCE_EXHAUSTED when the project's shared free-tier
    // allowance is spent. It is the most common way this endpoint fails and the
    // only one where waiting genuinely helps.
    if (
        text.includes("429") ||
        text.includes("resource_exhausted") ||
        text.includes("quota") ||
        text.includes("rate limit")
    ) {
        return "FinnaBot is handling a lot of questions right now and has reached its limit for the moment. Try again in a minute.";
    }
    if (text.includes("api key") || text.includes("permission") || text.includes("401") || text.includes("403")) {
        return "FinnaBot is not available right now. This is our end, not yours, and we can see it.";
    }
    return "FinnaBot could not answer that just now. Try asking again.";
}
