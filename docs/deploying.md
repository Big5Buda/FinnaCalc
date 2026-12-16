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
refreshed for missing or lagging symbols as `supporting` demand on the shared
`time_series` quota (at most `FINAZON_RPM_TIME_SERIES` − 2 calls per request).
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
   endpoint.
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
- Verify that /api/chat streams and Plaid banking works.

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
   store when the owner approves real traffic, and only after the
   [Plaid production readiness](#plaid-production-readiness) migration and
   checks below. Items are now stored with their Plaid environment, so a
   Production deployment never reads, counts or revokes Sandbox Items with the
   wrong secret. Native and web caches must still key balance and transaction
   snapshots by the `environment` field the bank routes now return; keep the
   Sandbox fixture deployment and app test identity intact. Do not delete or
   migrate Items or reset manual budgets to enable OAuth. See
   [Plaid's environment glossary](https://plaid.com/docs/quickstart/glossary/).

## Plaid production readiness

Adds environment-scoped Item storage, explicit real-time Balance, and
read-only Investments. API contract for clients:
[plaid-production-api.md](plaid-production-api.md). Nothing in this section
is done by a Vercel deploy; every step is an operator action.

### What changes

- `plaid_items` gains `plaid_env` (`sandbox` | `production`), `product`
  (`transactions` | `investments`) and `balance_refreshed_at`. Every read,
  count, list and disconnect is scoped to the deployment's `PLAID_ENV` and to
  one product. Budget (Transactions) and brokerage (Investments) Items have
  separate allowances (bank logins as before; two Investments Items, Pro
  preview five), lists and disconnect routes.
- `PLAID_ENV` fails closed: unset still means Sandbox, but any value other
  than `sandbox` or `production` (case and whitespace ignored), including the
  retired `development`, leaves every Plaid route at 503 `plaid_unavailable`.
  Setting both `PLAID_SECRET` and a different `PLAID_SECRET_<ENV>` for the
  active environment also fails closed.
- Account deletion revokes every Item in every environment, each with its own
  environment's secret, deleting each row only after its own removal. If any
  Item's environment cannot be called (unknown legacy row, or the other
  environment's secret is absent) nothing is revoked and the account is kept.
  `plaid_items.user_id` becomes `ON DELETE RESTRICT`, so an Item linked while
  an account is being deleted makes the auth delete fail instead of cascading
  a live credential away.
- Annual inactivity cleanup covers both products but only Items in
  environments this deployment holds a secret for; others are left to the
  deployment that owns them rather than failing the user's cleanup.
- `POST /api/plaid/holdings` (legacy one-shot import) now removes the Item
  it creates after reading. Before, every import left a billable Item that
  nothing stored and nothing could remove.
- New surfaces are opt-in and default off: `PLAID_REALTIME_BALANCE_ENABLED`
  and `PLAID_INVESTMENTS_ENABLED` must be exactly `true`. Off, their routes
  answer 404 `plaid_feature_disabled` and make no Plaid call. Investments
  disconnect stays available regardless, so a live Item can always be stopped.

### Environment variables (`apps/app` project)

| Variable | Required | Notes |
| --- | --- | --- |
| `PLAID_CLIENT_ID` | yes | Same id in every Plaid environment. |
| `PLAID_ENV` | no | `sandbox` (default) or `production`. Anything else disables Plaid. |
| `PLAID_SECRET` | yes | Secret for `PLAID_ENV`. |
| `PLAID_SECRET_SANDBOX` / `PLAID_SECRET_PRODUCTION` | no | The other environment's secret, used only to revoke its Items at account deletion and inactivity cleanup. Without it, account deletion of a user holding such Items answers 503 and keeps the account. |
| `PLAID_REALTIME_BALANCE_ENABLED` | no | `true` enables `POST /api/plaid/balance` (billable per Item per read). |
| `PLAID_BALANCE_COOLDOWN_SECONDS` | no | Per-Item minimum between live reads, default 300, allowed 60–86400. |
| `PLAID_INVESTMENTS_ENABLED` | no | `true` enables the Investments routes. |
| `PLAID_IOS_REDIRECT_URI` | no | Existing. Also applied to iOS Investments Link tokens. |

### Plaid Dashboard prerequisites (Production)

1. Production access approved for the FinnaCalc team, with **Transactions** and
   **Investments** enabled for Production, and **Balance** enabled before
   turning on `PLAID_REALTIME_BALANCE_ENABLED`. Balance and Investments are
   billed separately from Transactions; confirm pricing in the Dashboard
   before enabling either flag.
2. Link customization / use-case and Compliance Center items complete for
   Investments as well as Transactions, and OAuth institution registration
   status checked for the brokerages users will pick.
3. Allowed redirect URI `https://app.finnacalc.com/plaid/ios-oauth` already
   registered (see Native iOS bank OAuth). Web Link needs no redirect URI: the
   routes omit it and Plaid Link opens institution OAuth in its own window.

### Migration and cutover order

1. Back up `plaid_items` (row count and a dump restricted to operators; it
   holds live credentials).
2. Apply `apps/app/supabase/plaid_item_scope.sql` in the Supabase SQL editor,
   after `plaid_items.sql`, `plaid_item_limit.sql`, `bank_connection_addon.sql`
   and `annual_inactivity_cleanup.sql`. It is additive, idempotent and safe
   for the currently deployed application: that application's inserts get
   `plaid_env` from the token by trigger and `product` by default, and its
   five-argument admission function is kept.
3. Run the postflight from the end of that file:
   `select plaid_env, product, count(*) from public.plaid_items group by 1, 2;`
   Expect only `sandbox`/`production` and `transactions`. Existing rows are
   backfilled from each access token's own environment prefix. A row left with
   `plaid_env` NULL or `development` cannot be read by any deployment and
   blocks that user's account deletion (503). Resolve it with the owner:
   identify the environment from the Plaid Dashboard, then set `plaid_env`
   explicitly, or remove the Item at Plaid and delete the row. Never guess.
   Before applying, the migration can be exercised locally against a
   disposable PGlite engine (no company data):
   `node apps/app/supabase/tests/plaid-item-scope.mjs <path to @electric-sql/pglite/dist/index.js>`.
4. Deploy the application with both feature flags unset. Verify
   `GET /api/plaid/connections` returns `environment` and
   `capabilities: { realtimeBalance: false, investments: false }`, and that
   existing banks still refresh, list and disconnect.
5. Production credentials: set `PLAID_ENV=production`, `PLAID_SECRET` to the
   Production secret and, to keep account deletion working for users who hold
   Sandbox Items in the same store, `PLAID_SECRET_SANDBOX`, then redeploy
   (Vercel applies environment variables per deployment). Sandbox Items then disappear from
   Production lists and allowances without being deleted.
6. Enable `PLAID_INVESTMENTS_ENABLED=true`, then
   `PLAID_REALTIME_BALANCE_ENABLED=true`, each only after the owner approves
   the rollout and the Dashboard product is enabled. Verify with an isolated
   Sandbox deployment first; this repository's tests use static fixtures only
   and create no Items.

### Rollback

Roll back by keeping this build and switching the flags off; do not redeploy
pre-scope application code against a store that holds Investments rows or
Items from more than one environment. That older code loads every row
unscoped: it would refresh Investments Items as banks, count them against the
bank allowance, and could delete a credential after an `INVALID_ACCESS_TOKEN`
returned by calling another environment's Item with the wrong secret. If the
older code must return, first disconnect every Investments Item and keep the
store single-environment (point `PLAID_ENV` back at the environment of all
existing rows). The migration itself needs no rollback: its columns, trigger
and functions are inert to the older code. Reverting the foreign key to
`ON DELETE CASCADE` is possible but reopens the account-deletion race.

### Known limits

- Update-mode reconnect exists for Investments Items only
  (`/api/plaid/investments/link-token` with `itemId`). Bank Items that need a
  new sign-in still use disconnect and link again.
- Holdings, securities and investment activity are read live and not stored.
  Early activity reads can be shorter than the institution's full history
  while Plaid backfills; the API says so rather than claiming completeness.
- The real-time Balance cooldown is per Item per environment, stored in
  `plaid_items.balance_refreshed_at`; a failed vendor read still consumes it.

## Brokerage retirement

The app and website no longer link brokerages or place orders. Old clients will lose these routes on rollout. The manual website portfolio stays in browser storage.

Before rollout, reconcile prior grants with the provider and plan support for affected owners. Existing credentials, historical schema migrations and remote authorizations have not been removed. Do not drop the legacy session table. Account deletion checks for a remaining owner row before touching Apple, bank or account data. A row or unreadable store requires support intervention. Verify the table exists and is accessible to the service role before deployment.
