import { companyName } from "../investing/names";
import { fundamentalsFor } from "../investing/fundamentals";
import { symbolProfile } from "../investing/catalog";
import { symbolAbout } from "../investing/profiles";

type Quote = { price: number | null; change: number | null; changePct: number | null; asOf: string | null; isStale: boolean; name: string | null };

export async function stockResponse(symbol: string, quoteSrc: Quote,
    info: { name: string; exchange: string; status?: string } | null,
    window: { high: number | null; low: number | null }, hasIssuerFilings: boolean, missingMove: number | string = 0) {
    // After the quote, because a market cap and a P/E are a live price
    // against a filed denominator. Crypto has no filings, and neither do
    // funds; both come back as every-field-null and every row hides.
    const filings = hasIssuerFilings ? await fundamentalsFor(symbol, quoteSrc.isStale ? null : quoteSrc.price) : null;

    const quote = {
        "01. symbol": symbol,
        "05. price": quoteSrc.price === null ? "N/A" : String(quoteSrc.price),
        // This block keeps the legacy string shape the app decodes, where
        // "0"/"N/A" already mean "not known" (see MarketCapitalization
        // below). A null move stays on that convention rather than
        // stringifying to the literal "null", which would not parse.
        "09. change": String(quoteSrc.change ?? missingMove),
        "10. change percent": `${quoteSrc.changePct ?? missingMove}%`,
    };

    // The hand-kept sector universe knows the company name and sector for
    // the large caps people hold. It is the same list /api/market-overview
    // has always used; this route simply never consulted it, which is why
    // AAPL came back as "AAPL" with a null sector here and as "Apple Inc.",
    // "Technology" one route over.
    const profile = symbolProfile(symbol);
    // Written by us, not filed. The SEC publishes no business description
    // in structured form, so this is a hand-kept list covering the same
    // large caps the sector universe does. See lib/investing/profiles.
    const about = symbolAbout(symbol);
    // companyName layers the curated list over the SEC's free ticker file,
    // so this covers roughly 10,400 issuers rather than the 105 the
    // curated universe carries. Falling back to the symbol is last, and
    // it is why every page used to be titled with its own ticker.
    const name = (await companyName(symbol)) || info?.name || quoteSrc.name || symbol;
    const overview = {
        Name: name,
        // "0" and "N/A" are what the app already reads as "not known", so
        // an issuer whose filings don't support a figure keeps the old
        // value and the row keeps hiding itself.
        MarketCapitalization: filings?.marketCap != null ? String(Math.round(filings.marketCap)) : "0",
        // The app treats this exact string as "nothing to show", so a
        // symbol outside the curated list keeps hiding its paragraph.
        Description: about?.description ?? "No description available.",
        Logo: "",
        // Sent pre-formatted because the app prints this one verbatim.
        PERatio: filings?.peRatio != null ? filings.peRatio.toFixed(2) : "N/A",
    };

    const stats = {
        high52: window.high,
        low52: window.low,
        // Beta is a regression of this symbol's returns against an index.
        // Nothing in a filing carries it and Alpaca doesn't publish one,
        // so it stays null until something computes it from bars.
        beta: null,
        epsTTM: filings?.epsTTM ?? null,
        dividendYield: filings?.dividendYield ?? null,
        dividendsPerShareTTM: filings?.dividendsPerShareTTM ?? null,
        netMargin: filings?.netMargin ?? null,
        revenueGrowth: filings?.revenueGrowth ?? null,
        grossMargin: filings?.grossMargin ?? null,
        // MILLIONS of shares. The app's formatter divides by 1000 again
        // above 1000 to print "B", which is the Finnhub convention this
        // field was written against and which the iOS side still expects.
        sharesOutstanding:
            filings?.sharesOutstanding != null ? filings.sharesOutstanding / 1_000_000 : null,
    };

    const company = {
        exchange: info?.exchange ?? null,
        industry: null,
        sector: profile?.sector ?? null,
        ceo: null,
        // Not in SEC structured data. `dei` carries two facts per filer,
        // the cover-page share count and the public float; a headcount
        // lives in the 10-K's prose. Typing one by hand would print a
        // real, checkable figure that goes stale every February.
        employees: null,
        ipo: null,
        website: null,
        country: null,
        headquarters: about?.headquarters ?? null,
    };

    // Retired-ticker resolution came from a vendor feed that has been
    // removed with the rest of them; the field stays so older app builds
    // keep decoding this payload.
    return {
        quote,
        overview,
        stats,
        company,
        alias: null,
        marketData: {
            asOf: quoteSrc.asOf,
            isStale: quoteSrc.isStale,
            assetStatus: info?.status ?? null,
        },
    };
}
