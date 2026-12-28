"""Convert two official iShares holdings CSVs into the Supabase reference row."""

import argparse
import csv
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re

SOURCE = "BlackRock iShares IWB and IWM holdings, ranked by USD fund holding value"
SYMBOL = re.compile(r"[A-Z][A-Z0-9]{0,7}(?:[.-][A-Z0-9]{1,3})?")


def holdings(path, expected_fund):
    with path.open(encoding="utf-8-sig", newline="") as file:
        preamble = list(csv.reader([next(file), next(file)]))
        if " ".join(preamble[0]).strip() != ("iShares Russell 1000 ETF"
                if expected_fund == "IWB" else "iShares Russell 2000 ETF"):
            raise ValueError(f"{path.name} is not the {expected_fund} holdings CSV")
        date = datetime.strptime(preamble[1][1].strip(), "%b %d, %Y").date()
        for line in file:
            if line.startswith("Ticker,"):
                rows = csv.DictReader(file, fieldnames=next(csv.reader([line])))
                break
        else:
            raise ValueError(f"{path.name} has no holdings header")
        positions = {}
        for row in rows:
            ticker = (row["Ticker"] or "").strip().replace(" ", ".")
            if (row["Asset Class"] != "Equity" or row["Market Currency"] != "USD"
                    or not SYMBOL.fullmatch(ticker)
                    or row["Exchange"] in {"NO MARKET (E.G. UNLISTED)", "Non-Nms Quotation Service (Nnqs)"}):
                continue
            market_value = Decimal(row["Market Value"].replace(",", ""))
            price = Decimal(row["Price"].replace(",", ""))
            if market_value <= 0 or price <= 0:
                continue
            if ticker in positions:
                old_value, old_price = positions[ticker]
                if price != old_price:
                    raise ValueError(f"Ambiguous holdings price for {ticker}")
                market_value += old_value
            positions[ticker] = (market_value, price)
    return date, sorted(positions.items(), key=lambda item: (-item[1][0], item[0]))


def prepare(iwb, iwm):
    iwb_date, large = holdings(iwb, "IWB")
    iwm_date, small = holdings(iwm, "IWM")
    if iwb_date != iwm_date:
        raise ValueError("IWB and IWM disclosures must share the same holdings date")
    used = set()
    result = []
    for fund, group in [("IWB", large), ("IWM", small)]:
        selected = [(ticker, price) for ticker, (_, price) in group if ticker not in used][:1000]
        if len(selected) != 1000:
            raise ValueError(f"{fund} has fewer than 1,000 eligible unique stock holdings")
        for rank, (ticker, price) in enumerate(selected, start=1):
            used.add(ticker)
            result.append({"symbol": ticker, "fund": fund, "fundRank": rank, "referencePriceUsd": float(price),
                           "sharesOutstanding": None, "sharesAsOf": None, "epsTtmUsd": None})
    return {"singleton": True, "as_of": iwb_date.isoformat(), "source": SOURCE, "equity_reference": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("iwb", type=Path)
    parser.add_argument("iwm", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    seed = prepare(args.iwb, args.iwm)
    args.output.write_text(json.dumps(seed, separators=(",", ":")) + "\n", encoding="utf-8")
