import type { Metadata } from "next"
import { Database, Eye, FileText, Lock, Shield, Users, type LucideIcon } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/primitives"
import { PageBar, PageBody } from "@/components/shell/surface"

export const metadata: Metadata = {
    title: "Privacy Policy",
    description:
        "How FinnaCalc collects, uses, shares, and protects your information across the app and this site.",
}

export default function PrivacyPage() {
    return (
        <div className="mx-auto w-full max-w-4xl">
            <PageBar back={{ href: "/", label: "Home" }} title="Privacy Policy" />
            <PageBody className="flex flex-col gap-8">
                <Section icon={Eye} tint="text-primary" title="Introduction">
                    <P>
                        Your privacy matters to us. This Privacy Policy explains how we collect, use, share, and
                        protect your information when you use FinnaCalc, including its calculators, budgeting
                        tools, investing research, guided tax estimator, education content, and the FinnaBot
                        assistant.
                    </P>
                    <P>
                        By using FinnaCalc, you agree to how we collect and use information under this policy.
                        If you don&rsquo;t agree with it, please don&rsquo;t use it.
                    </P>
                </Section>

                <Section icon={Database} tint="text-positive" title="Information Collected">
                    <Sub>Information You Provide</Sub>
                    <Bullets
                        items={[
                            "Optional account details (name, email) if you sign up, stored with our authentication provider (Supabase)",
                            "Calculator, budgeting, and tax-estimator inputs are saved on your device. Optional AI analysis sends budget summaries and goals to Google; financial details included in messages or responses are retained as described below",
                            "Bank statements you import, which are parsed and stored only on your device",
                            "Messages you send to FinnaBot and the Budget Analysis assistant, and the answers you receive. This includes any portfolio holdings and weights carried in a message. Each conversation is kept as a record (see Data Security below)",
                            "Contact information and feedback when you reach out",
                        ]}
                    />
                    <Sub>Automatically Collected Information</Sub>
                    <Bullets
                        items={[
                            "The stock symbols and market pages you request (needed to fetch quotes, charts, and news)",
                            "Basic server logs (IP address, timestamps) when the app talks to our services",
                            "Device information such as OS version",
                        ]}
                    />
                    <Sub>Bank &amp; Brokerage Connections</Sub>
                    <Bullets
                        items={[
                            "Bank and brokerage links run through Plaid and SnapTrade. Your bank credentials go to them directly and never touch FinnaCalc's servers",
                            "Imported transactions and holdings are stored on your device. Optional AI questions can share portfolio holdings and weights with Google. FinnaBot can receive a selected budget summary with Budgeting Plus, portfolio context with Investing Plus, or both with Pro, where available and after AI-sharing permission. Financial details included in messages or responses are kept in conversation records",
                            "We temporarily cache brokerage activity records, including dividends, in server memory to show dividend history and reduce repeat requests. A cached record can be reused for up to two days, including a dated copy during an outage. We check current account access before returning records. These cache records are not written to our database.",
                        ]}
                    />
                    <P>
                        <strong className="font-bold">Important:</strong> Your budget, goals, history, and
                        tax-estimator answers live on your device. Optional AI analysis sends budget summaries and goals to Google. FinnaCalc keeps messages and responses, which can include financial details. The budget summary that Budget Analysis sends is not stored on its own. Sensitive tax fields (Social Security
                        numbers, bank details) are never saved, and the tax estimator does not transmit your
                        return, since e-filing isn&rsquo;t enabled for now.
                    </P>
                </Section>

                <Section icon={Users} tint="text-accent-purple" title="How Information Is Used">
                    <LeadBullets
                        items={[
                            ["Service Provision:", "To provide calculators, budgeting, market data, tax estimation, and the AI assistant"],
                            ["Personalization:", "To answer FinnaBot and Budget Analysis questions using what you share in that conversation. That is a budget snapshot in Budget Analysis, and the ticker symbols and portfolio weights on screen in the Portfolio Analysis chat"],
                            ["Improvement:", "To understand usage and improve the app"],
                            ["Communication:", "To respond to inquiries and provide support"],
                            ["Security:", "To detect, prevent, and address technical issues and security threats"],
                            ["Legal Compliance:", "To comply with applicable laws and regulations"],
                        ]}
                    />
                </Section>

                <Section icon={Lock} tint="text-negative" title="Information Sharing and Disclosure">
                    <P>
                        Personal information is not sold, traded, or otherwise transferred to third parties
                        except in the following circumstances:
                    </P>
                    <LeadBullets
                        items={[
                            ["Service Providers:", "Supabase (accounts), Plaid and SnapTrade (bank/brokerage links, under their own privacy policies), Google (AI responses for FinnaBot, which receives the message you send plus any budget snapshot or portfolio holdings and weights that conversation carries), and market-data providers that receive the ticker symbols you view. Public website charts and market widgets are embedded from TradingView, which receives normal connection information such as your IP address and viewed symbols under its own privacy policy; FinnaCalc does not send your manually entered share counts, costs or portfolio values to those widgets"],
                            ["Purchases:", "Payment is handled by whichever processor you subscribe through, Apple for in-app purchases or Stripe on our website. They hold your card details. FinnaCalc stores subscription identifiers, product, status, and purchase or expiry dates linked to your account to verify access. Each Apple subscription belongs to one FinnaCalc account"],
                            ["Legal Requirements:", "When required by law or to protect rights and safety"],
                            ["Business Transfers:", "In connection with a merger, acquisition, or sale of assets"],
                            ["Consent:", "When you have given explicit consent for sharing"],
                        ]}
                    />
                    <P>
                        For market quotes, charts, and ticker news, our servers send providers the relevant ticker
                        symbols and request details, such as chart intervals. A ticker may come from a watchlist or
                        a linked holding. These requests do not include your identity, holdings quantities, account
                        balances, or brokerage credentials.
                    </P>
                    <P>
                        AI features require you to confirm you are 18 or older and give separate permission to
                        share data with Google. You can decline and use other features, or stop future AI sharing
                        in Account. Turning sharing off does not delete earlier conversation records.
                    </P>
                </Section>

                <Section icon={Shield} tint="text-accent-orange" title="Data Security">
                    <P>App activity timestamps and confirmed connection-removal records are used to manage inactive connections and show a notice when you return. Free brokerage connections may be disconnected after 45 days of inactivity; connections for active annual subscribers who acknowledge the policy may be disconnected after 60 days. This does not cancel subscriptions. Reconnection remains available with the required active plan. Removal records are account-scoped and removed when the account is deleted.</P>
                    <P>
                        We use sensible technical and organizational safeguards to protect your information
                        from unauthorized access, alteration, disclosure, or loss.
                    </P>
                    <Bullets
                        items={[
                            "Budget, goals, and tax answers are stored on your device. Optional AI analysis shares budget summaries and goals with Google; financial details included in messages or responses are retained in conversation records. The tax estimator does not send your answers to our servers",
                            "AI conversation records are stored on our servers and scheduled for automatic deletion after 30 days by an hourly cleanup. A record holds your message, any portfolio context carried in it, and the model's responses, including text screened out before it reached you. Signed-in records are linked to your account and also deleted when you delete your account. Signed-out records have no account identifier but may contain details you include. This cleanup applies to our active transcript database; provider records and backups follow their separate retention policies",
                            "We record the most recent use of connected accounts and whether an investing subscription is active to manage those connections. Feedback is sent to our team through Resend with the contact details you provide, app version, and your account identifier when signed in",
                            "SSL/TLS encryption for everything sent to our services",
                            "Bank credentials handled only by Plaid and SnapTrade, never by FinnaCalc",
                            "Limited access to personal information on a need-to-know basis",
                            "Secure hosting infrastructure",
                        ]}
                    />
                    <P>
                        <strong className="font-bold">Note:</strong> While efforts are made to protect your
                        information, no method of transmission over the internet or electronic storage is 100%
                        secure. Absolute security cannot be guaranteed.
                    </P>
                </Section>

                <Section title="On-Device Storage & Preferences">
                    <P>The website's manual portfolio and watchlist are saved in this browser without an account and are separate from connected brokerage records. They do not sync across browsers or devices; clearing browser data removes them. Anyone using the same browser profile may be able to see them. Embedded TradingView displays may use their own cookies and storage; see <a href="https://www.tradingview.com/privacy-policy/" target="_blank" rel="noopener noreferrer" className="underline">TradingView's Privacy Policy</a>.</P>
                    <P>
                        The app stores your working data and preferences locally on your device rather than
                        with tracking cookies. In the iOS app, saved financial records are separated by FinnaCalc
                        account, with a separate guest space. Signing out hides that account's local records;
                        signing back in on the same device restores access. These records do not sync between
                        devices. Older device-wide records remain unassigned until you choose an account for them:
                    </P>
                    <LeadBullets
                        items={[
                            ["Your data:", "Budget items, savings and investing goals, history snapshots, watchlist, and tax-estimator answers"],
                            ["Preferences:", "Appearance (light/dark), chart settings, and similar choices"],
                            ["Notifications:", "Goal alerts and bill reminders are scheduled on your device; nothing about them is sent to a server"],
                        ]}
                    />
                    <P>
                        Deleting the app removes this local data. You can also clear budgeting data from the
                        Budgeting page and restart the tax estimator at any time. The app does not use
                        advertising trackers.
                    </P>
                </Section>

                <Section title="Your Privacy Rights">
                    <P>Depending on your location, you may have the following rights:</P>
                    <LeadBullets
                        items={[
                            ["Access:", "Request information about the personal data held about you"],
                            ["Correction:", "Request correction of inaccurate or incomplete information"],
                            ["Deletion:", "Request deletion of your personal information"],
                            ["Portability:", "Request a copy of your data in a structured format"],
                            ["Objection:", "Object to certain processing of your information"],
                        ]}
                    />
                </Section>

                <Section title="Children’s Privacy">
                    <P>
                        AI features are restricted to adults 18 or older. The other services are not intended for children under 13 years of age. Personal information
                        from children under 13 is not knowingly collected. If you are a parent or guardian and
                        believe your child has provided personal information, please make contact immediately.
                    </P>
                </Section>

                <Section icon={FileText} tint="text-primary" title="Changes to This Privacy Policy">
                    <P>
                        This Privacy Policy may be updated from time to time. You will be notified of any
                        changes by posting the new Privacy Policy on this page. You are advised to review this
                        Privacy Policy periodically for any changes.
                    </P>
                </Section>

                <Section title="Contact Us">
                    <P>
                        If you have any questions about this Privacy Policy or privacy practices, please make
                        contact:
                    </P>
                    <div className="flex flex-col gap-2 pt-1">
                        <Contact label="Help:" email="help@finnacalc.com" />
                        <Contact label="Inquiries:" email="info@finnacalc.com" />
                    </div>
                </Section>
            </PageBody>
        </div>
    )
}

function Section({
    icon: Icon,
    tint,
    title,
    children,
}: {
    icon?: LucideIcon
    tint?: string
    title: string
    children: React.ReactNode
}) {
    return (
        <Card>
            <CardHeader>
                <div className="flex items-start gap-3">
                    {Icon && <Icon className={`mt-0.5 h-6 w-6 shrink-0 ${tint ?? "text-foreground"}`} />}
                    <CardTitle className="min-w-0 text-xl leading-snug sm:text-2xl">{title}</CardTitle>
                </div>
            </CardHeader>
            <CardContent>
                <div className="flex flex-col gap-4">{children}</div>
            </CardContent>
        </Card>
    )
}

function P({ children }: { children: React.ReactNode }) {
    return <p className="text-base leading-7 text-muted-foreground">{children}</p>
}

function Sub({ children }: { children: React.ReactNode }) {
    return <h3 className="text-lg font-semibold text-foreground">{children}</h3>
}

function Bullets({ items }: { items: string[] }) {
    return (
        <ul className="flex list-disc flex-col gap-2 pl-5">
            {items.map((item) => (
                <li key={item} className="text-base leading-7 text-muted-foreground">
                    {item}
                </li>
            ))}
        </ul>
    )
}

function LeadBullets({ items }: { items: [string, string][] }) {
    return (
        <ul className="flex list-disc flex-col gap-3 pl-5">
            {items.map(([lead, rest]) => (
                <li key={lead} className="text-base leading-7 text-muted-foreground">
                    <strong className="font-bold">{lead}</strong> {rest}
                </li>
            ))}
        </ul>
    )
}

function Contact({ label, email }: { label: string; email: string }) {
    return (
        <p className="text-base leading-7 text-muted-foreground">
            <strong className="font-bold">{label}</strong>{" "}
            <a href={`mailto:${email}`} className="text-primary">
                {email}
            </a>
        </p>
    )
}
