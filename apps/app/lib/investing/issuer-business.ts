import descriptions from "./data/issuer-business-summaries.json"

// Bundled, issuer-matched Wikidata entity descriptions (CC0). The entity IDs
// in the bundle retain provenance. Nothing is fetched as a stock page opens.
const summaries: Record<string, { wikidata: string; description: string }> = descriptions

const reviewed: Record<string, string> = {
    "0001158449": "Advance Auto Parts sells replacement parts, batteries, accessories and maintenance supplies for cars and trucks. It serves repair shops and do-it-yourself customers through its stores and online.",
    "0000898173": "O’Reilly Automotive sells replacement parts, tools, batteries and maintenance supplies to repair shops and people who service their own vehicles.",
    "0000866787": "AutoZone sells replacement auto parts, fluids, tools and accessories. Its stores and commercial programs serve vehicle owners and repair shops.",
}

// Use exact SEC SIC activities where the code identifies what is made or sold.
// Broad categories such as miscellaneous retail or business services carry no copy.
const activities: Record<string, string> = {
    "1040": "Explores for, develops or produces gold and silver ores.",
    "1311": "Explores for and produces crude oil or natural gas.",
    "1389": "Provides services to companies that drill for and produce oil and gas.",
    "1531": "Develops residential properties and builds homes for sale.",
    "2834": "Develops or supplies pharmaceutical preparations used to prevent or treat disease.",
    "2836": "Develops or supplies biologic products used in medicine.",
    "3533": "Makes equipment used to drill, service or operate oil and gas wells.",
    "3663": "Makes equipment for radio, television or other communications systems.",
    "3674": "Designs or makes semiconductor chips and related electronic components.",
    "3714": "Makes parts or accessories for motor vehicles.",
    "3716": "Manufactures motorhomes and other motorized recreational vehicles.",
    "3823": "Makes instruments for measuring, displaying or controlling industrial processes.",
    "3826": "Makes instruments that laboratories use to analyze samples.",
    "3841": "Makes instruments and equipment used in medical or surgical procedures.",
    "3842": "Makes products such as orthopedic devices, prosthetics or surgical supplies.",
    "4213": "Transports freight by truck over longer distances.",
    "4400": "Provides transportation by water, such as shipping cargo or carrying passengers.",
    "4412": "Carries freight by sea between countries.",
    "4841": "Provides subscription television through cable or other pay-TV services.",
    "4911": "Generates, transmits or distributes electricity.",
    "4931": "Supplies electricity along with other utility services.",
    "5010": "Supplies vehicles or vehicle parts through wholesale channels.",
    "5013": "Distributes vehicle replacement parts and supplies to business customers.",
    "5531": "Sells automotive parts, accessories and maintenance supplies through retail channels.",
    "5812": "Operates restaurants or sells prepared food through restaurant locations.",
    "5961": "Sells merchandise directly to customers through mail-order or online channels.",
    "6021": "Offers bank deposit accounts and lends to individuals or businesses.",
    "6022": "Offers bank deposit accounts and lends to individuals or businesses.",
    "6035": "Accepts savings deposits and provides loans such as residential mortgages.",
    "6036": "Accepts savings deposits and provides loans such as residential mortgages.",
    "6141": "Provides consumer credit such as installment financing or personal loans.",
    "6211": "Provides brokerage, securities dealing or underwriting services.",
    "6282": "Advises clients on investments or manages portfolios for them.",
    "6311": "Provides life insurance or related products such as annuities.",
    "6324": "Provides health coverage through hospital and medical service plans.",
    "6331": "Provides property or casualty insurance against losses such as damage or legal liability.",
    "6411": "Helps clients find or manage insurance coverage through brokerage or agency services.",
    "6798": "Operates as a real estate investment trust, with investments tied to real property or real estate financing.",
    "7011": "Operates or provides lodging through hotels and similar properties.",
    "7372": "Develops and sells software products that customers can use without a custom build.",
    "7373": "Designs and integrates computer systems for business or institutional customers.",
    "7374": "Processes data or operates computing systems for customers.",
    "8071": "Tests patient specimens and provides diagnostic laboratory services.",
    "8200": "Provides education or training services.",
    "8742": "Advises organizations on management and business operations.",
}

export function issuerBusiness(cik: string | null, sic: string | null): string | null {
    if (cik && Object.hasOwn(reviewed, cik)) return reviewed[cik]
    if (cik && Object.hasOwn(summaries, cik)) return summaries[cik].description
    return sic && Object.hasOwn(activities, sic) ? activities[sic] : null
}
