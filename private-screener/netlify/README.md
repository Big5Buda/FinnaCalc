# Private Alpaca Screener refresh

The isolated Netlify project uses this directory as its base. Deploy with a
repository checkout that includes `apps/app/lib/market-provider` for bundling.
FinnaCalc's existing production deploy has its own configuration.

The scheduled function starts the background worker every five minutes during
the weekday UTC envelope. Both check the regular US equity session, including
holidays and early closes, against the existing FinnaCalc calendar. The
calendar currently covers 2026–2028. The worker uses a database lease to prevent
overlapping provider requests, spaces Alpaca calls below 200 per minute, and
honors provider quota-reset and retry headers within the time left in the run.

Configure server-side secrets for the isolated worker:

- `ALPACA_SCREENER_JOB_TOKEN`
- `ALPACA_SCREENER_DATA_KEY` and `ALPACA_SCREENER_DATA_SECRET` for the separately
  authorized market-data connection
- `ALPACA_SCREENER_FEED` as `iex`, `sip`, or `delayed_sip`, according to the
  verified entitlement
- `ALPACA_SCREENER_SUPABASE_URL` and `ALPACA_SCREENER_SUPABASE_SERVICE_KEY` for
  the approved Supabase environment

Apply `apps/app/supabase/alpaca_screener.sql` to the approved environment and
populate its singleton `alpaca_screener_input` with the output of
`python3 prepare_russell.py IWB.csv IWM.csv reference.json`. The inputs are the
official iShares holdings CSVs for the same as-of date. The script selects
1,000 unique listed USD equity holdings from each by fund holding value and
excludes non-equity holdings and overlaps. These are fund holdings proxies
for the Russell indexes. Refresh the two files together when membership changes.

The holdings price can provide a reference quote. The fund's share quantity
cannot provide issuer shares outstanding. `screenerReferenceFromFacts` reuses
the Key Stats parser on SEC Company Facts with a verified share basis. SEC's
bulk Company Facts archive is appropriate at this scale. The five-minute worker
does not re-download filings. Any missing issuer shares or EPS stays empty.

The worker collects Alpaca snapshots in batches for the 2,000 fixed holdings.
Market cap uses the pinned reference price and the initial verified share count.
Intraday refreshes preserve that category while updating price and P/E. Relative volume divides the feed's
trading-day volume so far by the mean daily volume over each lookback. Both
sides use the same feed. Monthly returns use the latest eligible close at or
before each calendar-month boundary from split-adjusted historical data. The
daily historical summaries and the published rows are replaced in place.

The stored data and Market Movers view are service-role only. Verify the
feed's display rights before adding an app-facing reader for other users.
