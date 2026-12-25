# Alpaca Paper owner preview

This branch tests connecting a single owner's existing Alpaca Paper account,
manually confirmed simulated equity orders, and Portfolio Analysis from paper
positions. The application code can be included in the release branches.
The Alpaca connection and order routes are enabled exclusively in the
owner-only Preview. Keep all test settings and credentials off Production
and other branches.

## Setup

1. Use the Vercel preview branch URL for `codex/alpaca-paper-testing`. Set the
   OAuth application's exact callback to that HTTPS origin plus
   `/api/alpaca/connect/callback`. This Alpaca Connect client is separate from
   the saved Alpaca market-data key pair. Keep callback access compatible with
   Alpaca OAuth while retaining FinnaCalc's signed-in owner checks. If Vercel
   protects the generated branch URL, use the approved dedicated branch
   domain `alpaca-paper-test.finnacalc.com` when one is assigned. Keep the
   shared project's deployment protection in place.
2. On that preview branch only, configure `ALPACA_PAPER_TEST_ENABLED=true`,
   `ALPACA_PAPER_TEST_OWNER_ID` (the tester's verified Supabase user UUID),
   `ALPACA_OAUTH_CLIENT_ID`, `ALPACA_OAUTH_CLIENT_SECRET`,
   `ALPACA_OAUTH_REDIRECT_URI`, and `ALPACA_TOKEN_ENCRYPTION_KEY` (an independent
   base64-encoded 32-byte secret). Use Vercel secrets for credentials. Create
   a user in a separate Supabase test project and apply
   `apps/app/supabase/alpaca_connections.sql` there. Configure its URL, service
   role and test user's UUID as `ALPACA_PAPER_TEST_STORE_URL`,
   `ALPACA_PAPER_TEST_STORE_SERVICE_ROLE_KEY`, and
   `ALPACA_PAPER_TEST_STORE_OWNER_ID`. The app signs in with its usual FinnaCalc
   identity, which the preview verifies before mapping it to the isolated
   storage user. The test does not run a migration against the FinnaCalc database.
3. Use a signed iOS Debug build with the matching preview URL and tester UUID
   in the external plist keys `FinnaAlpacaPaperTestOrigin` and
   `FinnaAlpacaPaperTestOwnerID`. Sign in as the authorized FinnaCalc tester.
   Never put OAuth or brokerage secrets in a client plist or commit.
4. Open Investing → Portfolio → Connect a brokerage → Alpaca. Select the
   paper account in the Alpaca consent screen. Use New Paper Order to review
   and confirm a simulated buy. After the broker shows a fill, refresh
   Portfolio, inspect Analysis, and review a simulated sell of available shares.

The server checks the deployment environment, branch, callback origin and
verified owner before exposing account data. OAuth start requests the paper
environment and trading scope. The connection is confirmed at Alpaca's paper
host before its token is stored. Provider requests can reach the paper trading
host and the fixed OAuth token endpoint. The test exposes no live trading
routes and uses no Alpaca market-data routes. Finazon supplies public market
data. Paper positions are separate from other brokerages. Paper dividends and
tax figures are outside this preview's Analysis.

Run the Alpaca Vitest suites and the disposable database fixture
`apps/app/supabase/tests/alpaca-connections.mjs` before deploying.

## Direct Paper connection for the private owner preview

If OAuth is unavailable, the preview can also use credentials from the owner's
existing Paper account. Verify the key pair against the Paper `/v2/account`
and `/v2/positions` endpoints first. Save a write-only JSON object with
`accountId`, `keyId`, and `secret` as
`ALPACA_PAPER_TEST_DIRECT_CREDENTIAL` on the designated Preview branch only.
Use the account ID returned by Paper.

In the isolated Supabase project, provision a Paper connection for the
storage-only owner using that account ID and a new attempt UUID. Set both
`scope` and `token_ciphertext` to the literal `paper-api-key`. This marker is
not a credential. Do not overwrite an existing connection. The normal
account, position, and confirmed order routes then use the verified Paper
connection. Disconnecting removes its database row. To revoke provider
access, remove the preview variable and revoke or rotate the key in Alpaca.
