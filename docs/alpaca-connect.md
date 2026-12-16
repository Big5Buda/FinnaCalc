# Alpaca Connect (paper trading, read-only live)

FinnaCalc links a user's **existing** Alpaca accounts through Alpaca's OAuth
("Connect API"):

- **paper**: account, positions and simulated market orders. Scope `trading`.
- **live**: account and positions, **read-only**. FinnaCalc requests no scope.
  Alpaca grants read access by default, and `trading` and `account:write` are
  its write scopes.

The two links are independent. A user can link either one, both, or neither.
Disconnecting one leaves the other untouched.

Code: `apps/app/lib/alpaca/*`, routes under `apps/app/app/api/alpaca/`, schema
`apps/app/supabase/alpaca_connections.sql`.

## Setup

1. **Migration.** Run `apps/app/supabase/alpaca_connections.sql` once in the
   Supabase SQL editor as `postgres`. It is safe to re-run. It creates three
   tables (RLS on, no policies, grants revoked from `anon` and `authenticated`)
   and security-definer functions that only `service_role` may execute.
   To verify it locally against PGlite:
   `node apps/app/supabase/tests/alpaca-connections.mjs <path>/@electric-sql/pglite/dist/index.js`.
2. **OAuth app.** In the Alpaca dashboard, register an OAuth app with the
   redirect URI `https://app.finnacalc.com/api/alpaca/connect/callback`.
3. **Environment (app project).** All four are required. If any is missing or
   malformed, every `/api/alpaca/*` route fails closed with `503
   alpaca_not_configured`, and the callback redirects with
   `error=unavailable`.

   ```
   ALPACA_OAUTH_CLIENT_ID=…
   ALPACA_OAUTH_CLIENT_SECRET=…
   ALPACA_OAUTH_REDIRECT_URI=https://app.finnacalc.com/api/alpaca/connect/callback
   ALPACA_TOKEN_ENCRYPTION_KEY=…   # openssl rand -base64 32
   ```

   The routes also need the existing `NEXT_PUBLIC_SUPABASE_URL`,
   `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`. The redirect
   URI must be `https`, must use exactly that path, and must match the
   registered value verbatim.

   Rotating `ALPACA_TOKEN_ENCRYPTION_KEY` makes every stored token unreadable.
   Affected connections then report `reconnect_required`, and users must link
   again.

## Security model

- **Identity.** Every route except the provider callback requires a verified
  Supabase access token (`Authorization: Bearer …`). User ids never come from
  the client. Every read and write is scoped to that user.
- **Fixed hosts.** Requests go only to these hosts:
  - authorize: `https://app.alpaca.markets/oauth/authorize`
  - token: `https://api.alpaca.markets/oauth/token`
  - paper API: `https://paper-api.alpaca.markets`
  - live API: `https://api.alpaca.markets`

  No URL, host or token is ever accepted from a request. Credentialed fetches
  use `redirect: "error"` and `cache: "no-store"`, and time out after 10s.
- **Live is read-only in code.** `alpacaRequest` throws on any non-GET to the
  live environment before `fetch` is called. No `live/orders` route exists. The
  order module names `"paper"` literally.
- **OAuth state.** 256 random bits, single use, valid for 10 minutes, stored
  only as a SHA-256 hash, and bound to the user and environment that started
  it. Starting again supersedes the user's unfinished attempts for that
  environment.
- **Exchange only after an authenticated finish.** The callback makes no
  provider call. It stores the authorization code AES-256-GCM-encrypted and
  bound to the attempt. `finish` takes the code once, exchanges it, rejects a
  granted scope that doesn't match the request, and verifies the account at
  the environment's API origin. Only then does it store the token.
  - Scope rules: paper must include `trading` and may include `data`. Live may
    include only `data`. `account:write` and unknown scopes are rejected
    everywhere.
  - Tokens therefore never exist outside `alpaca_connections`. An abandoned
    attempt leaves at most an expired, encrypted code. That code is cleared
    when the user next starts an attempt, and the attempt row is deleted after
    a day.
- **Token storage.** Tokens are AES-256-GCM encrypted, with additional
  authenticated data `alpaca-token:<user>:<environment>`, so a row copied to
  another user or environment won't decrypt.
- **Races.** Start, callback, finish, disconnect and order claim each take a
  per-(user, environment) advisory lock.
  - An older attempt can't overwrite a newer connection.
  - A disconnect cancels unfinished attempts.
  - Connection health marks apply only to the connection generation
    (`attempt_id`) that was read, so a slow failure can't mark a fresh
    reconnect as stale.
- **Errors.** Clients receive `{error, message, …}` with fixed text. Provider
  and database messages are never forwarded or logged.

## Disconnect and revocation

`POST /api/alpaca/{paper|live}/disconnect` deletes FinnaCalc's stored token and
cancels unfinished attempts. Alpaca documents no token revocation endpoint. The
response therefore says `providerRevocation: "manual_required"`, with a message
telling the user to sign in at app.alpaca.markets and remove FinnaCalc from the
apps connected to their account.

**Account deletion.** Every Alpaca table references `auth.users` with
`on delete cascade`, so deleting the FinnaCalc user removes the stored tokens,
attempts and order ledger in the same transaction. Rows are deliberately not
removed ahead of the user deletion: if that deletion failed, the user would be
disconnected while keeping their account.

## API contract (native client)

All responses are JSON with `Cache-Control: no-store, private`. The shared
failures are:

- `401 not_authenticated`
- `503 alpaca_not_configured`
- `503 storage_unavailable`
- `502 provider_unavailable`

### Connect

`POST /api/alpaca/connect/start` with `{"environment": "paper" | "live"}`

- `200 {authorizationUrl, attemptId, environment, expiresAt}`
- `400 invalid_environment`

Open `authorizationUrl` in `ASWebAuthenticationSession` with callback scheme
`finnacalc`.

`GET /api/alpaca/connect/callback` is reached by the browser from Alpaca and
answers with a `303` to one of:

- `finnacalc://alpaca-connect?attemptId=<uuid>`
- `finnacalc://alpaca-connect?error=invalid_request|unavailable` (the state is
  unknown or malformed, or the server isn't configured)

The redirect never carries a code, state or token. Denial and expiry are
reported by `finish`.

`POST /api/alpaca/connect/finish` with `{"attemptId": "<uuid>"}`

- `200 {state: "connected", environment, accountId, accountNumber}`
  - Idempotent: retrying the attempt that produced the current connection
    returns the same body.
- Otherwise `{error, message, state, environment, retryable, reason?}`:

| Status | error | state | Meaning |
| --- | --- | --- | --- |
| 409 | `attempt_pending` | `pending` | Callback not received yet, or another finish in flight. `retryable: true`, `Retry-After: 2`. |
| 409 | `authorization_denied` | `denied` | The user declined at Alpaca. |
| 409 | `connect_failed` | `failed` | `reason`: `token_exchange_failed`, `scope_mismatch`, `account_verification_failed`, `code_unreadable`, `invalid_callback`. Start again. |
| 410 | `attempt_expired` | `expired` | More than 10 minutes since start. |
| 409 | `attempt_superseded` | `superseded` | A newer attempt replaced it. |
| 409 | `attempt_canceled` | `canceled` | A disconnect canceled it. |
| 404 | `attempt_not_found` | `not_found` | Unknown, or started by another user. |

### Accounts and positions

`GET /api/alpaca/accounts`

```json
{
  "accounts": [{
    "environment": "paper",
    "connectionState": "active",
    "readOnly": false,
    "accountId": "…", "accountNumber": "PA…",
    "status": "ACTIVE", "currency": "USD",
    "cash": "100000.12", "equity": "100250.5", "buyingPower": "200000",
    "tradingBlocked": false, "accountBlocked": false,
    "tradeSuspendedByUser": false, "patternDayTrader": false,
    "noShorting": true,
    "canPlaceOrders": true,
    "linkedAt": "…", "lastVerifiedAt": "…",
    "failure": null
  }],
  "notLinked": ["live"]
}
```

- `connectionState` takes one of three values:
  - `active`: read just now.
  - `reconnect_required`: Alpaca refused the token, the account id changed, or
    the stored token is unreadable.
  - `unavailable`: Alpaca didn't answer.
- Provider fields are `null` unless the state is `active`. Amounts are
  Alpaca's decimal strings, verbatim. A malformed value becomes `null` and is
  never replaced by `0`.
- `noShorting` is reported for paper only.
- `failure` is `{code, at}`. `code` is one of `unauthorized`,
  `account_changed`, `token_unreadable`, `provider_unavailable`.
- A never-linked environment appears only in `notLinked`.

`GET /api/alpaca/{paper|live}/positions`

- `200 {environment, accountId, positions: [{symbol, quantity, quantityAvailable, marketValue, side, assetClass}]}`
- `404 not_linked`
- `409 reconnect_required`

`POST /api/alpaca/{paper|live}/disconnect` with `{}`

- `200 {disconnected: true, environment, wasLinked, providerRevocation: "manual_required", message}`

### Paper orders

No live order path exists.

`Order` has these fields:

```
{id, clientOrderId, symbol, side, type, timeInForce, quantity, notional,
 filledQuantity, filledAveragePrice, status, submittedAt, filledAt,
 canceledAt, failedAt, updatedAt}
```

`status` is Alpaca's status verbatim: `new`, `accepted`, `pending_new`,
`partially_filled`, `filled`, `canceled`, `rejected`, `expired` and the rest.

`GET /api/alpaca/paper/orders`

- `200 {environment, accountId, orders: Order[]}`: newest first, up to 100,
  all statuses.

`POST /api/alpaca/paper/orders`

```json
{"accountId": "<linked paper account id>", "symbol": "AAPL", "side": "buy",
 "quantity": "2", "clientOrderId": "<8–64 of A-Z a-z 0-9 . _ : ->",
 "type": "market", "timeInForce": "day"}
```

The scope is US-listed equities and ETFs (exchanges NYSE, NASDAQ, ARCA,
NYSEARCA, AMEX, BATS; asset class `us_equity`, active, tradable), market DAY
orders, and whole shares from 1 to 9,999,999 sent as a string. Orders are long
only.

- `type` and `timeInForce` are optional, and if sent must be `market` and
  `day`.
- Unknown fields are rejected.
- `accountId` must equal the linked paper account. The server re-reads the
  account before each new submission.
- A **sell** has two requirements:
  - The account's Alpaca configuration must have `no_shorting = true`.
    FinnaCalc never changes that setting, because doing so would need
    `account:write`.
  - The long position's `qty_available` must be at least the sell quantity.

  The broker-side setting is what keeps two racing sells from opening a short.

| Status | Body | Meaning |
| --- | --- | --- |
| 201 | `{environment, accountId, order, replayed: false}` | Placed by this request. |
| 200 | `{…, replayed: true}` | An earlier identical request placed it. |
| 202 | `{error: "order_status_unknown", state: "unknown", clientOrderId, retryable: true}` | See reconciliation below. |
| 400 | `invalid_order {field}` | Validation. |
| 409 | `client_order_id_conflict` | Same id, different order. Never a success. |
| 409 | `account_mismatch` | Confirmed account isn't the linked paper account. |
| 409 | `connection_changed` | Reconnect or disconnect happened before submission. Nothing was sent. |
| 409 | `reconnect_required` | Alpaca refused the token. |
| 422 | `order_rejected {reason}` | Alpaca rejected it (`provider_400`, `provider_403`, `provider_422`), confirmed by lookup. |
| 422 | `asset_not_found`, `asset_not_supported`, `account_not_tradable`, `shorting_not_disabled`, `insufficient_position` | Server-side checks. |

`GET /api/alpaca/paper/orders/{clientOrderId}`

- `200 {environment, accountId, clientOrderId, state: "submitted", order}`
- `200 {…, state: "unknown" | "rejected" | "submitted", order: null, reason}`
  - `order` is `null` when Alpaca has no order under the id. `"submitted"`
    with `order: null` means Alpaca stopped returning an order it had
    confirmed.
- `404 order_not_found`: this user didn't submit the id for the linked
  account.
- `409 client_order_id_conflict`

### Reconciliation semantics

- `clientOrderId` is sent to Alpaca as `client_order_id`. It is recorded per
  provider account, together with a hash of the payload: account, symbol,
  side, quantity, market, day.
- **At most one upstream POST per id.** Only the request that first claims an
  id submits it, once. Any later request with the same id and payload
  reconciles through `GET /v2/orders:by_client_order_id` only:
  - Found with matching terms: `200 replayed: true`.
  - Found with different terms: `409 conflict`.
  - Absent after an ambiguous submission: stays `202 unknown`.
- **Ambiguous** means a network error, a timeout, a 5xx, or an unreadable 2xx.
  It is resolved by an immediate lookup. If the lookup can't confirm an order,
  the answer is `202 unknown`, and the server never resubmits.
  - The client should show "Check status", poll the GET above, and show the
    Alpaca order history.
  - To place a deliberate new order, the client must use a **new**
    clientOrderId.
- **Definitive** results come only from Alpaca:
  - a found order (`submitted` or `conflict`);
  - a first-attempt 400, 403 or 422 that the lookup confirms is absent
    (`rejected`);
  - a 401 (`rejected`; the connection is marked `reconnect_required`).
- The same id with a different payload returns `409` even when Alpaca can't be
  reached.

## Not verified against Alpaca

The tests mock Alpaca. These points rest on the documentation, or on Alpaca's
public API behaviour as commonly reported, and need a sandbox check before
release:

- That the token response's `scope` lists what was granted.
- That a no-scope live token can read `/v2/account` and `/v2/positions`.
- That a duplicate `client_order_id` is rejected.
- The exact menu path a user follows to revoke an OAuth app at Alpaca.
