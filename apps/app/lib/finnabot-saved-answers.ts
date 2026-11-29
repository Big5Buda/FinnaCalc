type Turn = { role: "user" | "assistant"; content: string }
type SavedAnswer = { id: string; answer: string; questions: readonly string[] }

const answers: readonly SavedAnswer[] = [
    {
        id: "plans",
        answer: "Open Account → Plans to see the FinnaCalc subscriptions and what each one includes.",
        questions: ["where are plans", "where do i find plans", "where can i see plans", "how do i find finnaCalc plans", "where are finnacalc subscriptions"],
    },
    {
        id: "restore",
        answer: "In the iPhone app, open Account → Plans and tap Restore Purchases. Use the Apple Account that made the purchase.",
        questions: ["how do i restore purchases", "how to restore purchases", "where is restore purchases", "where do i restore my app store purchase"],
    },
    {
        id: "budget",
        answer: "Open Budgeting → My Budget to add or edit income and expenses. Use the Income and Expenses tabs to switch between them.",
        questions: ["where is my budget", "where do i find my budget", "how do i open my budget", "where do i enter income and expenses"],
    },
    {
        id: "history",
        answer: "Open Budgeting → History to see saved budget snapshots. You can save a snapshot from My Budget.",
        questions: ["where is budget history", "where do i find budget history", "how do i view budget history", "where are saved budget snapshots"],
    },
    {
        id: "analysis",
        answer: "Open Budgeting → Budget Analysis to see findings for the budget you have open. To generate a report, add income or expenses and allow AI sharing.",
        questions: ["where is budget analysis", "where do i find budget analysis", "how do i open budget analysis"],
    },
    {
        id: "watchlist",
        answer: "Open Investing → Watchlist to see the stocks and ETFs you've saved.",
        questions: ["where is the watchlist", "where is my watchlist", "where do i find the watchlist", "how do i open my watchlist"],
    },
    {
        id: "etf",
        answer: "An **exchange-traded fund (ETF)** holds a collection of investments, such as stocks or bonds. You can buy and sell ETF shares on an exchange during the trading day. What the fund holds determines its risk.",
        questions: ["what is an etf", "what's an etf", "what does etf stand for", "can you explain etfs", "what is an exchange-traded fund"],
    },
    {
        id: "compound-interest",
        answer: "**Compound interest** means earning interest on your starting amount and on interest you've already earned. When interest compounds on debt, interest added to the balance can itself accrue interest.",
        questions: ["what is compound interest", "what's compound interest", "how does compound interest work", "explain compound interest"],
    },
    {
        id: "emergency-fund",
        answer: "An **emergency fund** is money set aside for unexpected expenses or a loss of income. Keeping it accessible helps you cover those costs when they happen.",
        questions: ["what is an emergency fund", "what's an emergency fund", "what does emergency fund mean", "explain what an emergency fund is"],
    },
]

export function savedAnswer(messages: readonly Turn[], rawMessageCount: number, hasPersonalContext: boolean): SavedAnswer | undefined {
    // A later turn may use earlier private context even if it reads as generic
    // on its own. Only match a complete, standalone first question.
    if (hasPersonalContext || rawMessageCount !== 1 || messages.length !== 1 || messages[0].role !== "user") return
    const question = messages[0].content.normalize("NFKC").toLowerCase()
        .replace(/’/g, "'").trim().replace(/\s+/g, " ").replace(/[?.!]+$/, "")
        .replace(/^please,? /, "").replace(/,? please$/, "")
    return answers.find((entry) => entry.questions.some((alias) => alias.toLowerCase() === question))
}
