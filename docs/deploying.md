# Deploying

Two Vercel projects, one repo.

| Project | Root Directory | Domains |
| --- | --- | --- |
| marketing | `apps/web` | `finnacalc.com`, `www.finnacalc.com` |
| app | `apps/app` | `app.finnacalc.com` |

Both need **Settings → General → Include source files outside of the Root
Directory** switched **on**. Without it the build sees only its own folder, and
`npm install` fails with `E404 @finnacalc/shared` — the workspace package it
depends on lives at the repo root. (Verified: installing with only `apps/app`
present produces exactly that error.)

Neither app sets `installCommand`. Vercel detects npm workspaces from the root
lockfile and installs the whole tree; an override risks running install inside
the app folder, which is the failure above. The old `apps/app/vercel.json`
existed only to force npm over pnpm, which the root `package-lock.json` now
does on its own.

## Environment variables

**app** — everything it already had, plus:

```
NEXT_PUBLIC_SITE_ORIGIN=https://www.finnacalc.com
NEXT_PUBLIC_SESSION_COOKIE_DOMAIN=.finnacalc.com
SEC_CONTACT=FinnaCalc you@finnacalc.com
```

`SEC_CONTACT` is the User-Agent the five SEC-backed routes identify themselves
with — financials, statements, insider trades, fund holdings, congress filings.
The SEC rejects callers it can't reach, and it rate-limits by User-Agent, so a
deployment serving real traffic needs its own rather than the shared fallback in
`lib/sec.ts`. When it's wrong the server logs `[sec] 403 …` once per process and
the affected sections say the filings couldn't be loaded — they no longer render
empty, which used to look like the company files nothing.

**marketing**:

```
NEXT_PUBLIC_APP_ORIGIN=https://app.finnacalc.com
NEXT_PUBLIC_SITE_ORIGIN=https://www.finnacalc.com
```

`NEXT_PUBLIC_APP_ORIGIN` must be present in the **build** environment: the
`/api` proxy and the redirects in `apps/web/next.config.mjs` are both resolved
when the site is built, not per request. Change it and redeploy, or nothing
happens.

## Finazon provider limits

Apply `apps/app/supabase/market_acquisition.sql` before deploying the backend
that removes local per-minute quotas. The updated function retains its RPC
signature for rolling deployments and preserves cache and lease records.
New backend requests send a null legacy quota argument and fail closed
until the database update is installed. Finazon 429 responses record the
provider's retry time for the affected endpoint. No iOS release is required.

## Market rankings (Finazon, fixed six)

`GET /api/market-rankings?scope=finazon-basic` serves the top three most
active, movers, gainers and losers among a **fixed** set of six liquid U.S. stocks —
AAPL, AMZN, GOOGL, JPM, MSFT, NVDA — from the existing paid Finazon feed. It is
not a full-market leaderboard; every response says so in `scope`:

```
{ "sessionDate": "2026-12-07", "asOf": "2026-12-07T16:00:00.000Z", "delayMinutes": 0,
  "session": "intraday", "mostActive": [...], "movers": [...], "gainers": [...], "losers": [...],
  "scope": { "provider": "finazon-basic", "symbols": ["AAPL", ...], "volumeBasis": "regular-session-feed" } }
```

Every row is `{ symbol, name, volume, changePct, price }`. `price` is the close
at `asOf` — the same close `changePct` is computed from, never a separate spot
quote. `mostActive` ranks by volume; `movers` by absolute nonzero change, either
sign; `gainers` holds only positive and `losers` only negative changes; ties go
to the ASCII-first ticker and any list may be empty. `movers` and `price` were
added after the first release, so clients decode both as optional and this
backend deploys before any client that reads them.

Without `scope=finazon-basic` the route answers 503 and acquires nothing: older
iOS builds label this route's volume as extended-hours trading-day volume.

No new environment, account, migration or job. Evidence is the canonical
split-adjusted 5-minute chart series Stock Detail's 1D view already caches,
refreshed for missing or lagging symbols through the shared Finazon cache
and provider cooldown.
All six are compared at one shared cutoff on one session: price is the close of
the bar ending at `asOf`, change is against the prior session's closing bar from
the same series (both closes finite and positive), and volume sums the provider-reported share volume of the
split-adjusted regular-session bars from 09:30 through `asOf`
(`X-Finna-Volume-Scope: regular-session-feed` — Finazon's venues, not
consolidated volume; a later split rescales it like the prices). Every bar must
be present; a measured zero-volume bar counts as zero. A partial session older than 15 minutes is not ranked;
until the current session can rank, the latest completed session answers,
labelled `closed`. `delayMinutes` is 0 because Finazon promises no fixed delay —
`asOf` is the actual cutoff. Nothing rankable answers 429 with
`code: "rankings_warming"` and `Retry-After` while lagging symbols can still be
acquired, otherwise 503 (including when the `time_series` budget is configured
to zero).

`GET /api/market-rankings?scope=finazon-daily` serves an approved overnight
daily snapshot across up to 750 stocks once its database gates allow it, and
otherwise answers exactly as `scope=finazon-basic`. It needs the additive
`apps/app/supabase/market_rankings_daily.sql` migration, `pg_net`, and the
bootstrap cron in `apps/app/vercel.json`; every gate ships off. See the
[overnight rankings runbook](market-rankings-overnight.md).

## AI transcript retention

Before releasing the 30-day AI transcript policy, apply
`apps/app/supabase/ai_transcript_retention.sql` after `ai_transcripts.sql` and
verify a successful cleanup run. A Vercel deployment does not install the
Supabase Cron job. The [retention deployment and monitoring guide](ai-transcript-retention.md)
covers privileges, the exact cutoff, signed-out records and local SQL validation.

## Bank connection limit

Before deploying bank linking, run `apps/app/supabase/plaid_item_limit.sql` after
the existing `plaid_items.sql` table setup. It atomically caps each account at
two bank logins. Existing links can still refresh; adding a third requires
disconnecting one first.

## Stripe browser checkout (iOS and web)

Plans are sold through Stripe Checkout. The iOS app opens Checkout and the
customer portal in the default browser and reads the plan back from
`GET /api/billing/account`; App Store plans linked by earlier builds keep
working through the same read until they expire or are revoked. Nothing here
is live until these are done, in this order:

1. Run `apps/app/supabase/billing_customers.sql` after
   `billing_entitlements.sql` (safe to re-run). Until it exists, checkout
   answers 503 and the webhook answers 500 so Stripe retries.
2. Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and the six
   `STRIPE_PRICE_{PLUS,TRADER,PRO}_{MONTHLY,ANNUAL}` price ids. Prices must be
   active, recurring, per-unit, one month or one year. `/api/billing/prices`
   publishes only prices that meet that, and the app shows nothing else.
3. Webhook endpoint `https://app.finnacalc.com/api/billing/webhook` with
   `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated` and `customer.subscription.deleted`.
4. Customer portal: allow cancellation and switching between the six prices
   (plan changes happen there; checkout refuses while a subscription is live).
5. Checkout and portal must stay on `checkout.stripe.com` and
   `billing.stripe.com`: the app refuses any other host, so a Stripe custom
   domain needs an app update first.

Checkout refuses (409) an account with an active App Store plan, a live
Stripe subscription, or another checkout starting at the same moment, and
expires the account's other open Checkout Sessions before creating one.

## The paid extra bank login

Nothing charges for one yet, and nothing here starts charging on its own. The
server side is ready so that the day an add-on product exists, the only work
left is in App Store Connect.

Apply `apps/app/supabase/bank_connection_addon.sql` after
`apple_subscription_entitlements.sql` and `plaid_item_limit.sql`. It widens the
entitlement mirror's `tier` check to accept `bank_addon` and replaces
`save_plaid_item_with_limit` with a version that takes the cap as an argument.
The four-argument version is dropped in the same migration. Deploy order is
not fatal either way: the application asks for the five-argument function and
falls back to the four-argument one if it is not there yet, which caps at two
exactly as before. The add-on cannot raise anyone's allowance until the
migration has run.

What is now true without any further code:

- `com.finnacalc.bank.extra.monthly` is accepted by the sync route and by the
  Apple notification handler. Before this, submitting it would have thrown and
  taken the user's plan proofs down with it, since one unrecognised product id
  fails the whole batch.
- An add-on grant is stored beside the plan, not instead of it, and buys no
  feature: everything that reads entitlements matches `plus`, `trader` or
  `pro`, and `bank_addon` is none of them.
- The connection cap is `2 + active add-ons`, resolved per account in
  `lib/bank-allowance.ts` and enforced in all three places that used to
  hardcode two.
- `GET /api/plaid/connections` lists the linked banks with their item ids, so
  the app can disconnect one instead of all of them, and says which of them
  the plan includes.
- The two 409s from the bank routes now carry `code`, so the app can tell the
  cap apart from a connection owned by another account.

In App Store Connect the add-on must be an auto-renewable subscription in
**its own subscription group**. Products in one group are alternatives, so an
add-on sharing the plans' group would arrive as an upgrade and cancel the plan
it was meant to extend.

Cancelling is Apple's, not ours. Disconnecting the extra bank does not stop
the charge; the subscriber cancels the add-on in their App Store subscription
settings, and the app says so rather than implying we can do it for them.

## Native Sign in with Apple account deletion

The **app** server accepts a fresh native Apple authorization code at
`POST /api/account/delete`. It exchanges the code, verifies Apple's signed
identity against the authenticated user's Apple identity, then revokes the
refresh token before removing the account. Configure these server-only values:

- `APPLE_SIGN_IN_CLIENT_ID`: the native app bundle identifier, currently
  `com.finnacalc.FinnaCalcIOS` (must be enabled for Sign in with Apple).
- `APPLE_TEAM_ID`: the Apple Developer team that owns that identifier.
- `APPLE_SIGN_IN_KEY_ID`: a Sign in with Apple key for that team.
- `APPLE_SIGN_IN_PRIVATE_KEY`: that key's `.p8` PEM contents. Literal `\\n`
  escapes are accepted. Never use a `NEXT_PUBLIC_` variable for this key.

The server generates a five-minute ES256 client secret for each request. Codes
and tokens are never logged or retained by this flow. No redirect URI is sent
because native authorization does not use one. The Supabase Apple provider
must also accept the native bundle identifier.

When tokens or server credentials are unavailable, account deletion still
completes and returns `appleRevocation: "manual_required"`; the native app
directs the user to Apple's instructions for removing access. This fallback is
required by [Apple TN3194](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple).
Verify the configured flow with a disposable Apple-linked account before
submission; unit tests cannot validate Apple Developer configuration.

## Redirects off the root domain

Every path that used to be served by `www` and now lives on the subdomain
redirects from `apps/web/next.config.mjs`. Two waves stranded them: the 2024
per-calculator pages (`/loan-calculator` and friends, removed in #52) and every
application route (moved by #99).

Application routes are **308** — they live on the subdomain by design. Company
pages (`/about`, `/plans`, `/privacy`, `/terms`) are **307**, because the
marketing site may reclaim them and a cached 308 is hard to take back. `/advising`
stays a 404: that service doesn't exist, and sending it somewhere plausible
would be worse than the 404.

Next evaluates redirects **before** `beforeFiles` rewrites, so no redirect may
match `/api/*` — it would shadow the proxy below.

## The /api proxy

`www.finnacalc.com/api/*` forwards to the app origin because every installed
iOS build calls `www` (`APIConfig.baseURL` in the iOS repo). Removing the proxy
breaks every shipped copy of the app, and no App Store release fixes the ones
already installed. It stays until those builds are gone.

## Order of operations for the cutover

1. Point the existing project's Root Directory at `apps/app`, enable the
   outside-files toggle, redeploy, confirm green.
2. Create the marketing project on `apps/web` with the same toggle.
3. Set the environment variables above on both.
4. Attach `app.finnacalc.com` to the app project and verify it end to end —
   `www` is still serving the old app, so nothing is down yet.
5. Update the allowlists that validate an origin: Supabase (Site URL +
   redirect URLs), Google OAuth origins, Apple return URL, Stripe webhook
   endpoint, SnapTrade redirect.
6. Remove `finnacalc.com` and `www` from the app project, add them to the
   marketing project, update DNS. This is the cutover; expect a short gap.

Rolling back is step 6 in reverse and takes minutes.

## Verify after cutover

- `www.finnacalc.com` serves the marketing landing, sliders move
- `www.finnacalc.com/budgeting` → 308 to the app
- `www.finnacalc.com/loan-calculator` → 308 to `/calculators/loan`
- `www.finnacalc.com/about` → 307 to the app
- `www.finnacalc.com/api/market-stats?symbols=SPY` returns JSON — **this is
  what keeps installed iOS builds working**
- `app.finnacalc.com/sign-in` completes a real sign-in
- Stripe test checkout completes and the webhook logs a 200
- `/api/chat` streams, and the signed-in SnapTrade connection resolves its
  server-stored session through the proxy (requires configured keys)

## SnapTrade production key cutover

Apply the additive ownership migration before deploying key-aware routes, then
verify with the original registration key before enabling production registration.
Both sensitive key pairs stay in place. `SNAPTRADE_USE_PRODUCTION_KEY=true`
(Production only) makes the NEXT pair the **active key**; otherwise the original
Test pair is active (the current state). Since December 2026 every account, new
or existing, uses a session under the active key; sessions under the other key
are preserved for reversal but never used. Deploy the isolation-aware backend,
then apply `apps/app/supabase/snaptrade_key_isolation.sql` (composite primary
key `(user_id, client_id)`, unique `st_user_id`, exact-owner deletion RPC).
Follow the preparation, verification, ordering and reversal notes in
[SnapTrade key cutover](snaptrade-key-cutover.md#active-key-session-isolation-december-2026).

## Data left on the old origin

Budgets, goals and watchlists were saved in `localStorage` on
`www.finnacalc.com`; `app.finnacalc.com` is a different origin and starts
empty. The marketing site detects anything stranded there and offers to hand it
over to `app.finnacalc.com/migrate`; the old copy is cleared only after the new
one is written. See `packages/shared/src/storage.ts`.

## Internal developer investing access

`FINNACALC_DEVELOPER_INVESTING_USER_IDS` is an optional server-only comma-separated
list of exact verified Supabase user UUIDs. It defaults to no grants. Configure
only the owner-designated account after resolving its canonical UUID through
Supabase admin records; never use a client DEBUG flag, email/domain pattern, or
client-submitted user ID as authority. Do not expose this variable as NEXT_PUBLIC.

This dedicated allowance permits unlimited brokerage connections through the
existing investing plan gate. It creates no paid billing tier, grants no budgeting
access, and changes no brokerage ownership, consent or trading execution gate.
`GET /api/access/developer` verifies the current bearer identity and returns only
`investingDeveloperAccess` and `unlimitedBrokerageConnections`, with private/no-store
and Vary: Authorization. Native may reflect this server grant; local preview choices
cannot change it. Rebuild/redeploy production to apply or revoke operator config.

## Native developer plan preview

Set `FINNACALC_DEVELOPER_PREVIEW_USER_IDS` in the app backend environment to the
exact verified Supabase UUIDs of authorized test owners. This is a separate
server-only opt-in. Leave the existing investing, bank and AI allowlists in
place for their existing uses. The native Debug selector uses the caller's
`planPreviewAccess` from `/api/access/developer`. The preview header applies
only to verified owners and only in the participating feature routes.

Developer and Pro use the same preview. Both include up to five bank connections
for testing. Budgeting Plus preview includes two, and paid customer limits still
follow verified add-ons. Preview requests leave purchases, AI consent, report
quotas, and brokerage trading authorization in their existing paths. After
deployment, verify the owner access response and the bank allowance without
creating a Plaid Item or making a purchase.

## Native iOS bank OAuth

The candidate return URI is `https://app.finnacalc.com/plaid/ios-oauth`. Deploy
the exact path and its static association file on the app host. Verify that
`https://app.finnacalc.com/.well-known/apple-app-site-association` serves HTTP 200
as JSON without a redirect and that Apple's association CDN reports the same
path and signed application identifier. The browser fallback is static and does
not read or forward the OAuth state.

1. In the [Plaid Dashboard](https://dashboard.plaid.com/), use the existing
   FinnaCalc team and verify its Production or eligible Trial access, Transactions
   entitlement, and OAuth status for Bank of America, Wells Fargo, and Capital One.
   Complete the requested Link use-case description and any applicable OAuth
   registration in Compliance Center. Under **Build → API → Allowed redirect
   URIs**, add the exact URI above and save it. Do not use the marketing host, a
   URL with query parameters, a trailing slash, or a custom URL scheme. See
   [Plaid's iOS OAuth requirements](https://plaid.com/docs/link/ios/#set-up-universal-links).
2. On the Apple Developer account, enable Associated Domains for the existing
   FinnaCalc iOS App ID and obtain a profile containing that entitlement. Build
   the app with `FINNA_PLAID_IOS_OAUTH=YES`. Verify the signed application identifier
   and the `applinks:app.finnacalc.com` entitlement. The usual build remains
   available with the existing profile and omits the iOS Transactions hint.
3. After the host, Dashboard, and signing checks, set the backend's optional
   `PLAID_IOS_REDIRECT_URI` to the exact registered URI. It adds `redirect_uri`
   only to the existing authenticated iOS Transactions Link-token request. Leave
   it unset to keep existing clients and deployments on their current behavior.
   Verify OAuth return, success exchange and cancellation with an isolated Sandbox
   [First Platypus Bank OAuth App2App fixture](https://plaid.com/docs/link/oauth/#app-to-app-authentication)
   on a signed iPhone before approving a real institution test.
4. Use the matching Plaid Production credentials through the backend's secret
   store when the owner approves real traffic. Set `PLAID_ENV=production` only
   for that approved deployment with a separate Item store/account scope and an
   isolated app cache, or after a reviewed environment-aware transition. Sandbox
   access tokens do not work in Production. The current Plaid Item and native
   cached balance/transaction stores are scoped by signed-in account without a
   Plaid environment key. Keep the Sandbox fixture deployment, store and app
   test identity intact. Switching the shared backend in place can break Sandbox
   refresh, consume real connection slots with Sandbox Items, and leave mock
   balances in the app cache. Do not delete or migrate Items or reset manual
   budgets to enable OAuth. See [Plaid's environment glossary](https://plaid.com/docs/quickstart/glossary/).

## Optional brokerage execution release

Execution routes remain disabled unless `SNAPTRADE_TRADING_RELEASE_APPROVED=true`
and the stored session's original client is explicitly approved. Approval can use
`SNAPTRADE_TRADING_APPROVED_CLIENT_IDS` for known exact IDs or
`SNAPTRADE_TRADING_APPROVED_KEY_NAMESPACES=original` / `next` for existing server
credential slots. Namespaces do not select registration keys, migrate users or
change `SNAPTRADE_USE_PRODUCTION_KEY`. Unknown namespaces and missing/conflicting
credentials deny access. Clear/review namespace approval before replacing a key
in either slot; approval otherwise follows the configured slot.

Also require narrow reviewed `SNAPTRADE_TRADING_BROKER_CAPABILITIES` and working
version-3 order review storage. Prepare/apply the exact reviewed additive SQL only
after the metadata preflight; use its read-only postflight to verify RLS, ACLs and
version without consuming a review. No production fixture orders or reviews.
New trading consent flows additionally require
`SNAPTRADE_TRADE_CONNECTIONS_ENABLED=true`. Current artifact explicitly declares
its included execution/upgrade routes to status; default-off flags still prevent
both direct submission and native readiness. Never enable flags on an artifact
whose route manifest does not match its actual routes.

Initial reviewed scope can be whole-share USD common stocks/ETFs, Market/Day and
Limit/Day or GTC with brokerage preview. Actual original-key partner metadata,
per-link consent, account eligibility and listing support must agree. Alpaca Paper
requires details.is_paper=true; live ETRADE/ALPACA/SCHWAB require false. Missing
paper/live marker fails closed. BUY and SELL require provider-confirmed cash account;
SELL additionally requires confirmed long holdings. This does not certify settled funds or
fixed market costs. Developer investing access does not bypass these checks.

Before any release designate the restricted operator/evidence location and follow
[order reconciliation](snaptrade-order-reconciliation.md). Unknown/submitting
reviews are never unlocked by elapsed time, missing history or resubmission.
Rollback disables execution and retains durable rows for authoritative broker
reconciliation. Do not drop the review table or delete evidence to clear a lock.

Version3 captures durable owner generation before any provider review reads,
compares it at atomic creation/consume, increments on claim and terminal resolution,
and invalidates older reviews. Only exact known acknowledged orders can use bounded
real-time terminal detail reconciliation; submitting/unknown remains manual. The
next order always requires a new review and fresh provider reads. No automatic
resubmission or timed unlock. See the reconciliation runbook for exact guarantees.
