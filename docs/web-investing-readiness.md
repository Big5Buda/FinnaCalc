# Website Investing presentation and backend readiness

## Temporary presentation

`apps/app/lib/website-review.ts` preserves the original navigation and provides
restoration settings. `showAccountNavigation=false` hides the header
account menu and authenticated Investing navigation. The separate manualPortfolio setting now exposes a browser-local portfolio, analysis and watchlist without authentication; Goals stays hidden.
`showBondsNavigation=false` hides Bonds while retaining Where cash sits.
`showInvestingLessons=false` hides the Investing lesson section; the Education
library, reading pages and Cloudflare videos remain intact.

The website uses manual portfolios. Brokerage linking, history and order execution are retired. See docs/deploying.md for the prior connection lifecycle.

## Market-data permissions checked November 10, 2026

The shared provider requests `feed=iex` from Alpaca's production data host.
The owner reports a standard account with no confirmed written public-display
permission. Public access, a login requirement, no subscription charge and a
delay label do not themselves establish redistribution rights.

Alpaca's published support article says its API data cannot be redistributed:
https://alpaca.markets/support/redistribute-alpaca-api

Its published Terms separately limit ordinary use to personal/noncommercial
purposes and require 30 days' advance written notice for making a User
Application available to others. These sources do not establish that FinnaCalc
has the required permission; confirm the account's actual agreements with
Alpaca rather than treating an API key or the IEX feed as a license:
https://files.alpaca.markets/disclosures/library/TermsAndConditions.pdf

The owner authorized official TradingView embeds. useTradingView=true mounts their overview, chart, symbol info, profile, fundamentals, news and screener widgets and prevents the website market client from calling shared Alpaca-backed APIs. Existing custom research screens remain in code for a later licensed data setup. TradingView branding and external links remain; symbol availability and delay are disclosed, and no widget prices are extracted or used in portfolio math or orders. FinnaCalc includes the viewed symbol and display settings in widget configuration; it does not include holding quantities, costs or entered portfolio values. The widget Privacy/Terms disclosures were updated on the website only. This does not establish rights for the shared Alpaca/native feed or close its publicly reachable native API endpoints; those existing endpoints were not changed to avoid disrupting installed apps. The owner still needs to resolve that account-level permission separately.

An older Broker API sandbox example permits redistribution in that sandbox;
it does not establish permission for these production Trading API credentials.
This account-level question also applies to the shared native data feed. No
native API or iOS functionality was disabled by this website presentation work.

Official TradingView widgets are a potential display alternative, with their
branding and their own symbol availability/delay rules. They are embedded
displays, not a data API to extract into FinnaCalc's own cards, charts, AI or
order calculations. No switch or licensing agreement is implied by this note:
https://www.tradingview.com/widget/
https://www.tradingview.com/widget-docs/faq/data/

## Verification

Offline model tests cover finite/bounded input, dates, duplicate ticker updates, decimal rounding, complete/partial valuations, zero-price and zero-cost holdings, allocation basis, and malformed saved data. SSR checks verify the public pages never mount brokerage/auth hooks, still expose manual/watchlist actions, hide Bonds/Goals and header sign-in, and retain Education lessons. Market client tests prove no shared market API is requested in embed mode. Local Chrome screenshots show real TradingView overview and AAPL/TSLA charts with delay indicators. Native browser QA saved AAPL10at100/current125 (cost1000,value1250,gain250), added unpriced MSFT5at200 (portfolio value/gain blank, 50/50 cost allocation), and confirmed persistence after reload. iPhone16 emulation393x852 showed responsive chart and manual/watchlist actions; watchlist toggle persisted after reload and its disposable TSLA entry was removed. No real financial transactions were used.

## Discovery and portfolio presentation follow-up

Company-name/ticker search now offers matching links from the editorial stock/ETF catalog. Exact exchange-qualified tickers and unlisted ticker syntax can still open research; this is not a market-wide company search service. Every sector has individual stock choices, separate from its reference ETF chart. Company names and sectors are editorial metadata, with Alphabet/Meta in Communication; unknown holdings remain Unclassified. Funds/ETFs are a separate group, not a look-through sector estimate.

The manual portfolio and analysis both show a holdings table with company names, unrealized dollar gains and percentage gains relative to entered cost. Summary stats, a sector-mix donut, largest holding and top-three concentration use entered values when all positions are priced, otherwise cost basis. Partial pricing never creates an aggregate value or return. Zero cost does not yield an infinite percentage. These are snapshots, not time-weighted, annualized or historical returns.
