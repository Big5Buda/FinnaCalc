import { industryForSIC } from "../public-market/classification"
import { cikFor, secJson } from "../sec"
import { CURATED_ETFS, symbolProfile } from "./catalog"
import { symbolAbout } from "./profiles"
import { issuerBusiness } from "./issuer-business"
import profiles from "./data/sec-about.json"

type BundledIssuer = {
    cik: string
    sector: string | null
    sic: string | null
    industry: string | null
    headquarters: string | null
    website: string | null
}
const issuers: Record<string, BundledIssuer> = profiles

type Submission = {
    cik?: string
    tickers?: string[]
    sic?: string
    sicDescription?: string
    addresses?: { business?: { city?: string; stateOrCountry?: string; stateOrCountryDescription?: string; country?: string } }
    website?: string
}

const fundObjectives: Record<string, string> = {
    XLK: "Tracks technology companies in the S&P 500 Index.",
    VTV: "Tracks a broad index of large U.S. value stocks.",
    VUG: "Tracks a broad index of large U.S. growth stocks.",
    VT: "Tracks a global stock index covering developed and emerging markets.",
    TLT: "Tracks long-term U.S. Treasury bonds with remaining maturities greater than 20 years.",
    SGOV: "Tracks U.S. Treasury securities with remaining maturities of three months or less.",
    RSP: "Tracks an equal-weight version of the S&P 500 Index.",
    QQQM: "Tracks the Nasdaq-100 Index of large nonfinancial companies listed on Nasdaq.",
    IVV: "Tracks the S&P 500 Index of large U.S. companies.",
    IJH: "Tracks the S&P MidCap 400 Index of U.S. mid-sized companies.",
    EEM: "Tracks large- and mid-cap stocks in emerging markets.",
    EFA: "Tracks large- and mid-cap stocks in developed markets outside the United States and Canada.",
    AGG: "Tracks a broad index of U.S. investment-grade bonds, including Treasuries, corporate debt and mortgage-backed securities.",
    BND: "Tracks a broad index of taxable U.S. investment-grade bonds.",
    DIA: "Tracks the Dow Jones Industrial Average, a price-weighted index of 30 U.S. companies.",
    GLD: "Seeks to reflect the price of gold bullion, less fund expenses.",
    IWB: "Tracks the Russell 1000 Index of large- and mid-cap U.S. companies.",
    IWM: "Tracks the Russell 2000 Index of small-cap U.S. companies.",
    IWV: "Tracks the Russell 3000 Index, which spans large-, mid- and small-cap U.S. companies.",
    QQQ: "Tracks the Nasdaq-100 Index of large nonfinancial companies listed on Nasdaq.",
    SCHD: "Tracks the Dow Jones U.S. Dividend 100 Index, which screens for dividend history and financial strength.",
    SPY: "Tracks the S&P 500 Index of large U.S. companies.",
    VIG: "Tracks an index of U.S. companies with a record of increasing their dividends.",
    VNQ: "Tracks an index of U.S. real estate companies, including equity real estate investment trusts.",
    VOO: "Tracks the S&P 500 Index of large U.S. companies.",
    VTI: "Tracks a broad index of U.S. stocks across company sizes.",
    VXUS: "Tracks a broad index of stocks in developed and emerging markets outside the United States.",
}

const secTicker = (symbol: string) => symbol.replace(/\./g, "-")
const issuerIndustry = (text: string | null | undefined) =>
    text && !/^(unknown|not classified|blank checks)$/i.test(text) ? text : null

const sectors: Record<string, string> = {
    technology: "Technology", financials: "Financials", "real-estate": "Financials",
    consumer: "Consumer", healthcare: "Healthcare", energy: "Energy",
    utilities: "Energy", communication: "Communication", industrials: "Industrials",
    materials: "Industrials",
}

function websiteURL(raw: string | null | undefined): string | null {
    if (!raw) return null
    try {
        const url = new URL(raw.includes("://") ? raw : "https://" + raw)
        return url.protocol === "https:" && !url.username && !url.password && url.hostname.includes(".") ? url.href : null
    } catch {
        return null
    }
}

export async function issuerAbout(symbol: string, assetType: string | undefined, name: string) {
    const ticker = secTicker(symbol)
    const objective = Object.hasOwn(fundObjectives, ticker) ? fundObjectives[ticker] : null
    const curatedFund = objective !== null || CURATED_ETFS.some(fund => fund.symbol === symbol)
    const listingType = assetType?.toUpperCase().replace(/[ -]/g, "_")
    const fund = curatedFund || ["ETF", "EXCHANGE_TRADED_FUND"].includes(listingType ?? "")
    if (fund) return { fund, sector: null, industry: "Exchange-traded fund", headquarters: null, website: null,
        description: objective ?? `${name} is an exchange-traded fund.` }

    const curated = symbolAbout(symbol)
    const profile = symbolProfile(symbol)
    const bundled = Object.hasOwn(issuers, ticker) ? issuers[ticker] : null
    const sector = bundled?.sector ?? null
    let issuerCIK = bundled?.cik ?? null
    let { sic = null, industry = null, headquarters = null, website = null } = bundled ?? {}
    if (!bundled && (!listingType || ["COMMON_STOCK", "PREFERRED_STOCK", "ADR"].includes(listingType))) {
        const cik = await cikFor(symbol)
        if (cik.status === "ok") {
            const submission = await secJson<Submission>(`https://data.sec.gov/submissions/CIK${cik.data}.json`, 604800)
            if (submission.status === "ok") {
                const raw = submission.data
                if (String(raw.cik).padStart(10, "0") === cik.data && raw.tickers?.some(item => secTicker(item) === ticker)) {
                    issuerCIK = cik.data
                    industry = raw.sicDescription ?? null
                    sic = raw.sic ?? null
                    const address = raw.addresses?.business
                    headquarters = address?.city
                        ? [address.city, address.country || address.stateOrCountryDescription || address.stateOrCountry].filter(Boolean).join(", ")
                        : null
                    website = raw.website ?? null
                }
            }
        }
    }
    const classification = industryForSIC(sic)
    const category = classification?.label ?? issuerIndustry(industry)
    return {
        fund,
        sector: sector ?? profile?.sector ?? (classification ? sectors[classification.sectorId] ?? null : null),
        industry: category,
        headquarters: headquarters ?? curated?.headquarters ?? null,
        website: websiteURL(website),
        description: curated?.description ?? issuerBusiness(issuerCIK, sic),
    }
}
