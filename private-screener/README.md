# Owner-only paper Screener

This is a standalone Node 22 LAN companion for the native Debug Investing Screener. The production Next.js apps do not import it or expose its route. The default Finazon routes remain in the existing Next.js applications.

## Local setup

1. Use the existing approved FinnaCalc owner UUID and Supabase project. Put the settings below into a user-owned file with mode 600 outside the checkout. The owner ID must match the user returned by that project's authenticated user endpoint. Supply its anon or publishable key.
2. Sign in to the Alpaca Paper dashboard and locate an existing usable paper key and secret. Enter them in the private local file or an approved secret store. Keep them off the iPhone, out of Git and out of chat. If the dashboard shows no usable secret and issuing a replacement would be necessary, obtain authorization before creating or rotating anything.
3. Bind to an IPv4 address assigned to this Mac on the private LAN. Use a server certificate with that IP in its SAN and keep its TLS private key mode 600. Add the HTTPS origin and SHA-256 of the certificate DER to an external iOS Debug plist as `FinnaPrivateScreenerOrigin` and `FinnaPrivateScreenerCertificateSHA256`. Build using `FINNA_DEBUG_INFO_PLIST`. Retain the same TLS certificate, address and port for that build. The iPhone and Mac should be on the same private network.
4. From the repository root, start the listener with `node --env-file=/path/to/private-screener.env private-screener/server.mjs`. Sign in as the approved owner on the configured Debug app and open **Investing → Screener**.

The local file accepts these names.

```dotenv
FINNA_SCREENER_HOST=
FINNA_SCREENER_PORT=3051
FINNA_SCREENER_TLS_CERT_FILE=
FINNA_SCREENER_TLS_KEY_FILE=
FINNA_SCREENER_OWNER_ID=
FINNA_SCREENER_SUPABASE_URL=
FINNA_SCREENER_SUPABASE_ANON_KEY=
FINNA_ALPACA_PAPER_KEY_ID=
FINNA_ALPACA_PAPER_SECRET_KEY=
```

The listener accepts one GET route, `/api/private-screener`. It verifies the caller's bearer token with Supabase, compares the returned UUID to the configured owner, then authenticates the Alpaca pair on paper GET assets before using the market-data host. No order or positions methods are present. The remaining vendor GETs load most-actives, movers, batch snapshots and split-adjusted daily bars on the IEX feed. The Screener shares short-lived in-process raw acquisitions across its filters and rank changes. Its responses are private and noncacheable.

A missing or denied credential produces a Screener error in the configured Debug app. Without the test plist the existing public Finazon route remains the app's default. The existing stock-detail links use Finazon in either configuration.

Run `node --test private-screener/screener.test.mjs` for the isolated fixtures. [Historical endpoint](https://github.com/Big5Buda/FinnaCalc/blob/78bf85d/apps/app/app/api/screener/route.ts), [Alpaca authentication](https://docs.alpaca.markets/us/docs/authentication).
