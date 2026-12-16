# Plaid production API contract (December 2026)

Backend contract for production-ready Plaid Transactions, explicit real-time
Balance, and read-only Investments in `apps/app`. Native and web clients build
against this file. Deployment steps live in
[deploying.md](deploying.md#plaid-production-readiness).

Every route below:

- requires `Authorization: Bearer <Supabase access token>`; the user is resolved
  server-side and never taken from the body;
- honours the existing `X-FinnaCalc-Plan-Preview` owner header exactly as the
  bank routes already do;
- answers `Cache-Control: private, no-store`;
- answers errors as `{ "error": string, "code"?: string, ... }`. Branch on
  `code`, never on `error` text.

Shared error responses:

| Status | `code` | Meaning |
| --- | --- | --- |
| 401 | — | Signed out or expired token. |
| 403 | `plaid_plan_required` | Plan does not include the feature (Budgeting Plus/Pro for Balance, Investing Plus/Pro for Investments). |
| 404 | `plaid_feature_disabled` | Surface not enabled on this deployment (`PLAID_REALTIME_BALANCE_ENABLED` / `PLAID_INVESTMENTS_ENABLED` not `true`). Hide the entry point. |
| 503 | `plaid_unavailable` | Plaid not configured, `PLAID_ENV` invalid, or the Item store migration is missing. Retry later; do not offer Link. |
| 409 | `connection_cleanup_in_progress` | Link refused while an inactivity cleanup finishes (Link-token and link routes only). |

Every Item is stored with the Plaid environment (`sandbox` or `production`)
that created it. A deployment only reads, counts, lists and disconnects Items
of its own `PLAID_ENV`; `environment` in responses names it. Budget (Transactions)
Items and brokerage (Investments) Items are separate: each has its own list,
allowance and disconnect route, and neither route ever touches the other's Items.

## Transactions (existing shapes, additive fields)

`POST /api/plaid/create-link-token`, `POST /api/plaid/transactions`,
`GET /api/plaid/connections` and `POST /api/plaid/disconnect` keep their request
and response shapes. They now see only Transactions Items of the deployment's
environment. The transactions read is the existing complete paginated window
with the existing transfer evidence and currency fields. No balance call is
added to it. Additive fields:

- `POST /api/plaid/transactions` success body: `environment`
  (`"sandbox"` | `"production"`), and on each account `balanceLastUpdatedAt`:
  Plaid's `balances.last_updated_datetime` for the cached balance, `null` when
  Plaid does not supply it. `asOf` stays the time of this server read, not the
  institution's balance time. Key client caches by `environment`.
- `GET /api/plaid/connections`: `environment`, and
  `capabilities: { realtimeBalance: boolean, investments: boolean }` — whether
  this deployment serves each opt-in surface. No Plaid call and no charge;
  use it to decide whether to show the Balance and Investments entry points.
- Store or environment misconfiguration now answers 503 `plaid_unavailable`
  on these routes instead of a generic 500.

## Real-time Balance — `POST /api/plaid/balance`

Explicit, user-initiated refresh only. Each call is a billable
`/accounts/balance/get` per Item. Never call it on launch, on a timer, in a
background refresh or after every transactions refresh. The cached balances
already on `POST /api/plaid/transactions` remain the default display.

Request body (all optional):

```json
{ "itemId": "item-id", "accountIds": ["account-id"] }
```

- `itemId` limits the read to one of the caller's Transactions Items.
- `accountIds` (1–100 strings) requires `itemId`.
- Any other key (for example a mistyped `itemID`) answers 400
  `invalid_request`, so a typo can never widen a billable read to every Item. An `itemId` the caller does not own in this
  environment answers 404 `plaid_item_not_found`. A malformed body answers 400
  `invalid_request`.

200 response (at least one Item read, or no Items linked):

```json
{
  "asOf": "2026-12-15T18:00:00.000Z",
  "environment": "production",
  "partial": false,
  "accounts": [{
    "itemId": "item-id",
    "institution": "Bank name or null",
    "accountId": "account-id",
    "name": "Checking",
    "mask": "0000 or null",
    "type": "depository or null",
    "subtype": "checking or null",
    "current": 100.25,
    "available": null,
    "limit": null,
    "currency": "USD or null",
    "unofficialCurrency": null,
    "lastUpdatedAt": "ISO-8601 or null"
  }],
  "items": [{
    "itemId": "item-id",
    "institution": "Bank name or null",
    "status": "ok",
    "accountCount": 1
  }]
}
```

- Every number is Plaid's value or `null`. A missing balance, limit or
  currency is `null`, never `0` or `"USD"`; show an em dash with a reason.
- `lastUpdatedAt` is Plaid's `last_updated_datetime` when the institution
  reports one; `null` means the institution did not say. `asOf` is when this
  server made the read.
- `items[].status`: `ok` | `cooldown` (this Item had a live read within the
  cooldown; carries `retryAfterSeconds`; nothing was billed) |
  `login_required` (the institution needs the user to sign in again; this
  backend has no update-mode Link for bank Items yet, so the existing path is disconnect and
  link again) | `rate_limited` (Plaid balance limit; wait before retrying) |
  `unavailable` (institution cannot return a real-time balance right now) |
  `failed`. Non-`ok` entries other than `cooldown` carry `code`, Plaid's
  `error_code`.
- Cooldown: each Item can be read live at most once per
  `PLAID_BALANCE_COOLDOWN_SECONDS` (default 300, allowed 60–86400). The claim
  is stored in the database before the Plaid call, so retries, double taps
  and concurrent devices cannot bill twice inside the window.
- `partial: true` when some Items failed; their accounts are absent, other
  Items' accounts are present.

429 response, code `plaid_balance_cooldown`: every requested Item is cooling
down. Same body plus `error` and `retryAfterSeconds`. Keep showing the cached
balances.

502 response: every Item failed (none cooling down only). Same body plus
`error`, `accounts: []`.

## Investments (read-only)

Separate Investments Link, stored Item, read, and disconnect. Holdings,
securities and activity are read live from Plaid on each explicit request and
are not stored by FinnaCalc. Nothing here can place an order or move money.

Allowance: two Investments Items per account (developer Pro preview: five),
counted separately from bank logins and per environment.

### `POST /api/plaid/investments/link-token`

Body: `{ "platform"?: "ios", "itemId"?: string }`.

Without `itemId` this starts a new Investments Link. With `itemId` it is
update-mode Link (reconnect) for an Item that reported `login_required`: the
Item must be one of the caller's Investments Items in this environment (else
404 `plaid_item_not_found`), the allowance does not apply, and the token
carries the Item's access token and no products. On update-mode success the
client must not call `/link` or exchange the public token; read again with
`POST /api/plaid/investments`.

On iOS, when the deployment has
`PLAID_IOS_REDIRECT_URI` set to the registered universal link
(`https://app.finnacalc.com/plaid/ios-oauth`), the token carries that
`redirect_uri`, the same path as bank OAuth. Web omits it and Plaid Link opens
institution OAuth in its own window.

- 200 `{ "link_token": string, "mode": "create" | "update" }`
- 409 `investment_connection_limit_reached` `{ allowance, connected }` (create mode only)
- 400 `invalid_request` for a malformed `itemId`

### `POST /api/plaid/investments/link`

Body: `{ "public_token": string, "institution"?: string }`. Exchanges and
stores the Item through the same atomic admission as bank links: the cap is
enforced in one database transaction, and a newly created Item that cannot be
stored is removed at Plaid.

- 200 `{ "itemId": string, "connections": [...], "allowance": number, "environment": string }`
  (`connections` as in `GET` below)
- 400 `invalid_request` when `public_token` is missing
- 409 `connection_cleanup_in_progress` before any token exchange
- 409 `investment_connection_limit_reached` `{ allowance }` or
  `investment_owned_by_another_account`
- 500 `{ error }` when the outcome could not be confirmed; refresh the list
  before retrying

Right after linking, Plaid may still be preparing the data; the read reports
that as `pending` (below) rather than as empty holdings.

### `GET /api/plaid/investments`

No Plaid call, no cost. Management listing: requires sign-in only, and is
deliberately not behind `PLAID_INVESTMENTS_ENABLED` or the plan check, so a user
whose plan lapsed or whose deployment switched the surface off can still find
and disconnect a live Item. `linkAvailable` is `true` only when the flag is on
and the plan allows Investments; when `false`, show the list with Disconnect
only (no Link, no read).

```json
{
  "environment": "production",
  "linkAvailable": true,
  "connections": [{ "itemId": "item-id", "institution": "Broker or null", "linkedAt": "ISO-8601 or null" }],
  "allowance": 2,
  "connected": 1
}
```

### `POST /api/plaid/investments`

Explicit read of holdings, securities and dated activity. Body (all optional):

```json
{ "itemId": "item-id", "startDate": "2026-09-16", "endDate": "2026-12-15" }
```

- Dates are `YYYY-MM-DD`. Defaults: `endDate` today (UTC), `startDate` 90 days
  earlier. `startDate` must not be after `endDate`, the span may not exceed
  730 days, and `endDate` may not be in the future. Violations, and any key other than
  `itemId`, `startDate` or `endDate`, answer 400 `invalid_request`.
- Activity paging is complete for what Plaid currently holds: every page of
  `/investments/transactions/get` for the window, or that Item's activity
  reports `failed` (never a half-paged list). It is not a claim that the
  institution's history is complete: right after linking, Plaid may answer 200
  with only recent activity while it fetches older history, so an early read
  of a 90-day or longer window can be shorter than a later one. Clients must
  not present an empty or short list as "no activity" for the whole window;
  say the history is as provided so far.

200 response:

```json
{
  "asOf": "2026-12-15T18:00:00.000Z",
  "environment": "production",
  "window": { "startDate": "2026-09-16", "endDate": "2026-12-15" },
  "partial": false,
  "items": [{
    "itemId": "item-id",
    "institution": "Broker or null",
    "holdingsStatus": "ok",
    "activityStatus": "pending",
    "activityCode": "PRODUCT_NOT_READY",
    "accounts": [{
      "accountId": "account-id", "name": "Brokerage", "mask": null,
      "type": "investment", "subtype": "brokerage",
      "current": 1000.5, "available": null,
      "currency": "USD or null", "unofficialCurrency": null
    }],
    "holdings": [{
      "accountId": "account-id", "securityId": "security-id",
      "quantity": 10, "institutionPrice": 50.05,
      "institutionPriceAsOf": "YYYY-MM-DD or null",
      "institutionValue": 500.5, "costBasis": null,
      "currency": "USD or null", "unofficialCurrency": null
    }],
    "securities": [{
      "securityId": "security-id", "name": "Name or null",
      "tickerSymbol": "TICK or null", "type": "etf or null",
      "subtype": "etf or null", "isCashEquivalent": false,
      "closePrice": 50.05, "closePriceAsOf": "YYYY-MM-DD or null",
      "currency": "USD or null", "unofficialCurrency": null
    }],
    "transactions": [{
      "investmentTransactionId": "id", "accountId": "account-id",
      "securityId": "security-id or null", "date": "YYYY-MM-DD",
      "name": "BUY TICK", "type": "buy", "subtype": "buy",
      "quantity": 1, "price": 50.05, "amount": 50.05, "fees": null,
      "currency": "USD or null", "unofficialCurrency": null
    }],
    "totalTransactions": 1
  }]
}
```

- `holdingsStatus` / `activityStatus`: `ok` | `pending` (Plaid is still
  preparing data, `PRODUCT_NOT_READY`; refresh shortly) | `login_required`
  (reconnect with update-mode Link: `link-token` with this `itemId`) |
  `rate_limited` | `unavailable` | `failed`. Non-`ok` parts carry `holdingsCode` / `activityCode` and their
  arrays are empty. `accounts` and `securities` come from whichever read
  succeeded.
- `costBasis`, prices, fees and currencies are exactly Plaid's values or
  `null`. Clients must not derive returns from a `null` cost basis, assume USD,
  or sum values across different currencies.
- Plaid sign convention for `amount`: positive is cash out of the account
  (e.g. a buy), negative is cash in (e.g. a sell or dividend).
- `partial: true` when any requested part failed or is pending.

502 response: every Item failed both reads. Same body plus `error`.

### `POST /api/plaid/investments/disconnect`

Body: `{}` removes every Investments Item in this environment;
`{ "itemId": string }` removes one. Only exactly `{}` means all. An empty
body, malformed JSON, any key other than `itemId` (for example a mistyped
`itemID`), or an `itemId` that is not a non-empty string answers 400
`invalid_request` before anything is removed. Requires sign-in only: it is deliberately
not behind `PLAID_INVESTMENTS_ENABLED` or the plan check, so a user who lost
the plan, or a deployment that switched the surface off, can still stop a
live, billable Item. Plaid `/item/remove` happens first; only a
confirmed (or already-gone) removal deletes the stored credential.

- 200 `{ "removed": number, "remaining": number }` (an `itemId` the caller does
  not hold removes nothing: `removed: 0`)
- 502 `{ "removed": number, "error": string }` — nothing was deleted for the
  failed Items; retry is safe.

Account deletion and annual inactivity cleanup remove Investments Items with
bank Items.

## Legacy one-shot holdings

`POST /api/plaid/create-link-token` with no body (product `investments`) and
`POST /api/plaid/holdings` keep their existing shapes for installed clients.
`/api/plaid/holdings` now removes its never-stored Item at Plaid after the
read, so each import no longer leaves a billable Item nobody can reach. New
clients use the Investments routes above.
