"""Build bundled issuer profiles from a holdings CSV and public SEC submissions.

Supply the public IWV holdings CSV, SEC company_tickers_exchange.json, and a
directory of SEC submissions JSON files named by zero-padded CIK. The SEC's
bulk submissions archive or its individual Submissions API can supply these.
"""
import argparse
import csv
import json
import sys
from pathlib import Path

SECTORS = {
    "Information Technology": "Technology",
    "Financials": "Financials",
    "Real Estate": "Financials",
    "Health Care": "Healthcare",
    "Consumer Staples": "Consumer",
    "Consumer Discretionary": "Consumer",
    "Communication": "Communication",
    "Communication Services": "Communication",
    "Energy": "Energy",
    "Utilities": "Energy",
    "Industrials": "Industrials",
    "Materials": "Industrials",
}

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("holdings", type=Path)
parser.add_argument("tickers", type=Path)
parser.add_argument("submissions", type=Path)
args = parser.parse_args()
holdings = args.holdings.read_text(encoding="utf-8-sig")
lines = holdings.splitlines()
header = next(i for i, line in enumerate(lines) if line.startswith("Ticker,Name,"))
sectors = {
    row["Ticker"].replace(".", "-"): SECTORS.get(row["Sector"])
    for row in csv.DictReader(lines[header:]) if row["Asset Class"] == "Equity"
}

tickers = json.loads(args.tickers.read_text())
by_symbol = {}
for row in tickers["data"]:
    item = dict(zip(tickers["fields"], row))
    symbol = item["ticker"].replace(".", "-")
    by_symbol.setdefault(symbol, set()).add(item["cik"])

profiles = {}
for symbol, sector in sorted(sectors.items()):
    identities = by_symbol.get(symbol, set())
    if len(identities) != 1:
        continue
    cik = next(iter(identities))
    filename = args.submissions / f"{cik:010}.json"
    if not filename.is_file():
        continue
    raw = json.loads(filename.read_text())
    if int(raw["cik"]) != cik or symbol not in {t.replace(".", "-") for t in raw.get("tickers", [])}:
        continue

    address = raw.get("addresses", {}).get("business") or {}
    region = address.get("stateOrCountryDescription") or address.get("stateOrCountry")
    country = address.get("country")
    if address.get("isForeignLocation") == 1 or country or (region and len(region) > 2):
        region = country or region
    headquarters = ", ".join(part for part in (address.get("city"), region) if part) if address.get("city") else None
    industry = raw.get("sicDescription") or None
    profiles[symbol] = {"cik": f"{cik:010}", "sector": sector, "sic": raw.get("sic") or None,
                        "industry": industry, "headquarters": headquarters, "website": raw.get("website") or None}

print(f"{len(profiles)} verified profiles for {len(sectors)} equity symbols", file=sys.stderr)
print("{")
for i, (symbol, profile) in enumerate(profiles.items()):
    print("  " + json.dumps(symbol) + ": " + json.dumps(profile, ensure_ascii=False)
          + ("," if i + 1 < len(profiles) else ""))
print("}")
