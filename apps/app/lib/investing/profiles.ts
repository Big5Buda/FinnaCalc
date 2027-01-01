/** Business summaries for the curated equity catalogue. Keep copy factual and
 * avoid forecasts, shifting rankings and time-sensitive company metrics. */
export type SymbolAbout = {
    /** One or two sentences. See the rules above before editing. */
    description: string
    /** Operating headquarters, "City, ST". */
    headquarters: string
}

export const SYMBOL_ABOUT: Record<string, SymbolAbout> = {
    // Technology
    AAPL: { description: "Apple develops the iPhone, Mac, iPad and Apple Watch. It also sells software and services built around those devices, including the App Store, iCloud and Apple Music.", headquarters: "Cupertino, CA" },
    MSFT: { description: "Microsoft operates the Azure cloud platform and develops Windows, Microsoft 365 and enterprise software. Its other businesses include LinkedIn, Xbox and gaming studios.", headquarters: "Redmond, WA" },
    NVDA: { description: "NVIDIA designs graphics processors, networking equipment and accelerated computing systems. Its CUDA software supports applications in AI, scientific computing, professional graphics and gaming.", headquarters: "Santa Clara, CA" },
    GOOGL: { description: "Alphabet operates Google Search, YouTube, Android and Google Cloud. Its Google services sell advertising and subscriptions, and its other businesses include autonomous driving company Waymo.", headquarters: "Mountain View, CA" },
    META: { description: "Meta Platforms operates Facebook, Instagram, WhatsApp and Messenger. It sells advertising across its platforms and develops consumer hardware and software for virtual and augmented reality.", headquarters: "Menlo Park, CA" },
    AMD: { description: "AMD designs CPUs, graphics processors and AI accelerators for data centers and personal computers. It supplies chips for game consoles and embedded applications.", headquarters: "Santa Clara, CA" },
    AVGO: { description: "Broadcom supplies semiconductors for networking, storage, broadband and wireless devices. Its infrastructure software business includes VMware and tools for managing enterprise systems.", headquarters: "Palo Alto, CA" },
    ORCL: { description: "Oracle provides database software, cloud infrastructure and enterprise applications. Customers use its products for work such as managing business records, running workloads and planning resources.", headquarters: "Austin, TX" },
    CRM: { description: "Salesforce develops cloud applications for managing sales, customer service and marketing. It also offers analytics through Tableau and workplace collaboration through Slack.", headquarters: "San Francisco, CA" },
    ADBE: { description: "Adobe makes software for creating images, video and other digital content, working with documents and managing digital marketing. Its products include Photoshop, Premiere Pro and Acrobat.", headquarters: "San Jose, CA" },
    INTC: { description: "Intel designs processors and other chips for personal computers and data centers. It also operates fabrication facilities that manufacture chips for Intel and external customers.", headquarters: "Santa Clara, CA" },
    CSCO: { description: "Cisco provides networking equipment and software for businesses, service providers and data centers. Its other products cover cybersecurity, observability and workplace collaboration.", headquarters: "San Jose, CA" },
    QCOM: { description: "Qualcomm designs chips used in mobile devices, vehicles and connected products. It also licenses patents used in cellular communications.", headquarters: "San Diego, CA" },
    TXN: { description: "Texas Instruments makes analog and embedded processing chips. Its components manage power, convert signals and control devices in industrial, automotive and consumer electronics.", headquarters: "Dallas, TX" },
    IBM: { description: "IBM provides enterprise software, consulting and computing infrastructure. Its products include Red Hat hybrid-cloud software, mainframe systems and tools for enterprise AI.", headquarters: "Armonk, NY" },

    // Healthcare
    UNH: { description: "UnitedHealth Group provides health insurance through UnitedHealthcare. Its Optum businesses provide care, administer pharmacy benefits and supply technology and services to health organizations.", headquarters: "Eden Prairie, MN" },
    JNJ: { description: "Johnson & Johnson develops prescription medicines and medical technology. Its businesses cover areas such as oncology and immunology, surgical devices and orthopedics.", headquarters: "New Brunswick, NJ" },
    LLY: { description: "Eli Lilly develops and sells prescription medicines, including treatments for diabetes, obesity, cancer, immune disorders and neurological conditions.", headquarters: "Indianapolis, IN" },
    ABBV: { description: "AbbVie develops medicines for conditions in immunology, cancer, neuroscience and eye care. Its aesthetics business sells products including Botox Cosmetic.", headquarters: "North Chicago, IL" },
    MRK: { description: "Merck develops medicines and vaccines for people, with activities in areas including cancer and infectious diseases. It also offers medicines, vaccines and related services for animals.", headquarters: "Rahway, NJ" },
    PFE: { description: "Pfizer researches, makes and sells medicines and vaccines. Its businesses include oncology, internal medicine, immunology and infectious disease.", headquarters: "New York, NY" },
    TMO: { description: "Thermo Fisher Scientific supplies instruments, chemicals, consumables and software to laboratories. It also supports drugmakers with clinical research, development and contract manufacturing.", headquarters: "Waltham, MA" },
    ABT: { description: "Abbott Laboratories develops medical devices, diagnostics, nutrition products and branded generic medicines. Its products include FreeStyle Libre glucose monitors and cardiovascular devices.", headquarters: "North Chicago, IL" },
    DHR: { description: "Danaher supplies instruments, consumables and software for diagnostics and life sciences. Its biotechnology businesses also serve companies that develop and manufacture medicines.", headquarters: "Washington, DC" },
    AMGN: { description: "Amgen develops and sells medicines in areas including inflammation, cancer, cardiovascular disease and bone health. Its portfolio includes biologic therapies.", headquarters: "Thousand Oaks, CA" },
    BMY: { description: "Bristol Myers Squibb develops and sells medicines for cancer, blood disorders, immune diseases and cardiovascular conditions.", headquarters: "Princeton, NJ" },
    GILD: { description: "Gilead Sciences develops antiviral treatments for diseases including HIV and viral hepatitis. It also develops cancer medicines, including cell therapies.", headquarters: "Foster City, CA" },
    ISRG: { description: "Intuitive Surgical develops robotic systems that assist surgeons with minimally invasive procedures. It sells the systems, related instruments and accessories, and provides service and training.", headquarters: "Sunnyvale, CA" },
    CVS: { description: "CVS Health operates retail pharmacies, administers pharmacy benefits through Caremark and sells health insurance through Aetna. It also provides primary care and other health services.", headquarters: "Woonsocket, RI" },
    MDT: { description: "Medtronic develops medical devices for conditions treated in cardiology, diabetes care, surgery and neuroscience. Its products include pacemakers, insulin pumps and surgical systems.", headquarters: "Dublin, Ireland" },

    // Financials
    JPM: { description: "JPMorgan Chase provides consumer and business banking through Chase. It also offers investment banking, markets, payments and asset management services.", headquarters: "New York, NY" },
    BAC: { description: "Bank of America provides deposits, lending and payments for consumers and businesses. It also operates Merrill wealth management and serves corporate and institutional clients.", headquarters: "Charlotte, NC" },
    V: { description: "Visa operates a network that connects banks, merchants and payment providers and processes electronic payments. Financial institutions generally issue the cards and provide credit.", headquarters: "San Francisco, CA" },
    MA: { description: "Mastercard operates a global payments network that routes card and other electronic payments. It also sells services covering fraud prevention, data analytics and identity verification.", headquarters: "Purchase, NY" },
    GS: { description: "Goldman Sachs advises companies on mergers and financing, helps clients trade securities and manages investments for institutions and individuals.", headquarters: "New York, NY" },
    WFC: { description: "Wells Fargo provides deposit accounts, credit cards, mortgages and other loans. It also serves commercial and corporate clients and offers wealth management.", headquarters: "San Francisco, CA" },
    MS: { description: "Morgan Stanley provides investment banking and trading services for institutional clients. Its other businesses manage assets and provide brokerage and advice to individuals.", headquarters: "New York, NY" },
    BLK: { description: "BlackRock manages investments for institutions and individuals, including the iShares fund family. It also licenses Aladdin software for investment operations and risk management.", headquarters: "New York, NY" },
    C: { description: "Citigroup serves multinational businesses through transaction banking and provides investment banking and trading. Its U.S. consumer business includes credit cards and retail banking.", headquarters: "New York, NY" },
    AXP: { description: "American Express issues payment cards, operates a card network and provides services to merchants. It earns card fees, merchant fees and interest on eligible lending.", headquarters: "New York, NY" },
    SCHW: { description: "Charles Schwab provides brokerage and investment services to individuals and independent advisers. It also operates a bank and offers managed portfolios, funds and related services.", headquarters: "Westlake, TX" },
    USB: { description: "U.S. Bancorp serves individuals and businesses through U.S. Bank. Its operations include lending and deposits, merchant payment processing and investment and custody services.", headquarters: "Minneapolis, MN" },
    PNC: { description: "PNC Financial Services provides consumer and business banking, corporate lending and treasury services. It also offers private banking and asset management.", headquarters: "Pittsburgh, PA" },
    COF: { description: "Capital One provides credit cards, consumer deposits, auto lending and commercial banking. Its operations also include the Discover card and payment network businesses.", headquarters: "McLean, VA" },
    PYPL: { description: "PayPal provides digital payments for consumers and merchants. It operates PayPal and Venmo and supplies merchant payment processing through Braintree.", headquarters: "San Jose, CA" },

    // Consumer
    AMZN: { description: "Amazon operates online stores and a marketplace for third-party sellers. It also provides cloud computing through Amazon Web Services and sells advertising, subscriptions and digital entertainment.", headquarters: "Seattle, WA" },
    TSLA: { description: "Tesla designs and sells electric vehicles, energy storage systems and solar products. It also operates a charging network and develops vehicle software and driver-assistance features.", headquarters: "Austin, TX" },
    HD: { description: "The Home Depot supplies building materials, tools, appliances and other home improvement products through stores and online. It serves homeowners and professional contractors.", headquarters: "Atlanta, GA" },
    MCD: { description: "McDonald’s operates and franchises quick-service restaurants. Franchise agreements generate royalties and rent, and company-operated restaurants sell food and beverages directly.", headquarters: "Chicago, IL" },
    NKE: { description: "Nike designs and markets athletic footwear, apparel and equipment, including the Jordan and Converse brands. It sells through retail partners and its own stores and digital channels.", headquarters: "Beaverton, OR" },
    SBUX: { description: "Starbucks operates and licenses coffee shops that sell beverages and food. It also distributes branded packaged coffee and other products through retail partners.", headquarters: "Seattle, WA" },
    LOW: { description: "Lowe’s sells appliances, tools, building supplies and other home improvement products to homeowners and professional customers through stores and digital channels.", headquarters: "Mooresville, NC" },
    TGT: { description: "Target sells groceries, apparel, household essentials and general merchandise through stores and online. Its assortment includes national names and its own brands.", headquarters: "Minneapolis, MN" },
    COST: { description: "Costco operates membership warehouses where customers buy groceries and general merchandise. It also earns membership fees and offers ancillary services such as pharmacies and fuel.", headquarters: "Issaquah, WA" },
    WMT: { description: "Walmart sells groceries and general merchandise through stores and online. It operates Sam’s Club membership warehouses and offers services including marketplace fulfillment and advertising.", headquarters: "Bentonville, AR" },
    PG: { description: "Procter & Gamble sells household and personal care products under brands including Tide, Pampers, Gillette and Crest. Its categories include laundry, grooming, oral care and health.", headquarters: "Cincinnati, OH" },
    KO: { description: "The Coca-Cola Company owns and markets beverage brands including Coca-Cola, Sprite and Fanta. It sells concentrates, syrups and finished beverages through bottlers and other distribution partners.", headquarters: "Atlanta, GA" },
    PEP: { description: "PepsiCo sells snacks, foods and beverages through brands including Lay’s, Doritos, Quaker, Pepsi and Gatorade. Its businesses manufacture and distribute products in multiple regions.", headquarters: "Purchase, NY" },
    BKNG: { description: "Booking Holdings provides online travel and dining reservations through brands including Booking.com, Priceline, Agoda, Kayak and OpenTable.", headquarters: "Norwalk, CT" },
    TJX: { description: "TJX operates discount stores including T.J. Maxx, Marshalls, HomeGoods and Winners. Its stores sell a changing assortment of apparel and home merchandise.", headquarters: "Framingham, MA" },

    // Energy
    XOM: { description: "ExxonMobil produces oil and natural gas, refines petroleum and produces chemicals. It also sells fuels, lubricants and other products made from petroleum and natural gas.", headquarters: "Spring, TX" },
    CVX: { description: "Chevron explores for and produces oil and natural gas. Its downstream businesses refine crude oil and market fuels, lubricants and related products.", headquarters: "Houston, TX" },
    COP: { description: "ConocoPhillips develops and operates oil and natural gas projects. Its activities include exploring for reserves, developing wells and selling produced oil and gas.", headquarters: "Houston, TX" },
    SLB: { description: "SLB provides technology and services for oil and gas development. Its products and services cover reservoir evaluation, drilling, well construction and production.", headquarters: "Houston, TX" },
    OXY: { description: "Occidental produces oil and natural gas, including from the Permian Basin. It also makes chemicals and develops projects involving carbon management.", headquarters: "Houston, TX" },
    PSX: { description: "Phillips 66 refines and markets fuels and operates pipelines, terminals and other midstream assets. It also participates in petrochemicals and renewable fuels.", headquarters: "Houston, TX" },
    EOG: { description: "EOG Resources explores for and produces oil, natural gas and natural gas liquids. Its operations focus on onshore development, including U.S. shale formations.", headquarters: "Houston, TX" },
    MPC: { description: "Marathon Petroleum refines crude oil and markets transportation fuels. Its midstream operations move and store crude oil, refined products and natural gas.", headquarters: "Findlay, OH" },
    VLO: { description: "Valero Energy operates refineries that produce fuels and other petroleum products. It also produces ethanol and participates in renewable diesel manufacturing.", headquarters: "San Antonio, TX" },
    KMI: { description: "Kinder Morgan transports and stores natural gas, refined fuels, crude oil and other products through pipelines and terminals. Its customers include utilities, producers and fuel distributors.", headquarters: "Houston, TX" },
    WMB: { description: "Williams operates natural gas gathering, processing and transmission infrastructure. Its Transco pipeline serves markets across the eastern United States.", headquarters: "Tulsa, OK" },
    HAL: { description: "Halliburton provides equipment, software and services for drilling, completing and producing oil and gas wells. Its work includes cementing and hydraulic fracturing.", headquarters: "Houston, TX" },
    DVN: { description: "Devon Energy develops and produces oil, natural gas and natural gas liquids from onshore fields in the United States.", headquarters: "Oklahoma City, OK" },
    HES: { description: "Hess historically explored for and produced oil and natural gas. Its operations included the Bakken region and offshore interests in Guyana.", headquarters: "New York, NY" },
    BKR: { description: "Baker Hughes supplies oilfield equipment and services. It also makes turbines, compressors and other equipment used in gas processing and industrial operations.", headquarters: "Houston, TX" },

    // Communication
    NFLX: { description: "Netflix provides subscription streaming for series, films and other entertainment. It produces and licenses programming and offers advertising-supported plans in some markets.", headquarters: "Los Gatos, CA" },
    DIS: { description: "Disney develops and distributes entertainment through studios, television networks and streaming services. It also operates theme parks, resorts, cruise ships and consumer products businesses.", headquarters: "Burbank, CA" },
    T: { description: "AT&T provides wireless phone service and fixed internet, including fiber broadband. It also supplies connectivity and network services for businesses.", headquarters: "Dallas, TX" },
    VZ: { description: "Verizon provides wireless communications, home internet and enterprise network services. Its products include mobile plans and fiber and fixed-wireless broadband.", headquarters: "New York, NY" },
    CMCSA: { description: "Comcast provides broadband and other communications services. It also operates entertainment businesses including NBCUniversal studios, Peacock, theme parks and Sky.", headquarters: "Philadelphia, PA" },
    CHTR: { description: "Charter Communications provides internet, television, mobile and voice services under the Spectrum brand. It serves households and businesses in the United States.", headquarters: "Stamford, CT" },
    TMUS: { description: "T-Mobile US provides wireless voice and data plans and fixed-wireless home internet. Its mobile service brands include T-Mobile and Metro by T-Mobile.", headquarters: "Bellevue, WA" },
    SPOT: { description: "Spotify provides audio streaming for music, podcasts and audiobooks. It offers paid subscriptions and ad-supported listening and licenses content from rights holders.", headquarters: "Stockholm, Sweden" },
    EA: { description: "Electronic Arts develops and publishes video games. Its portfolio includes EA Sports series, The Sims and Apex Legends, with revenue from game sales and ongoing services.", headquarters: "Redwood City, CA" },
    TTWO: { description: "Take-Two develops and publishes video games through Rockstar Games, 2K and Zynga. Its franchises include Grand Theft Auto and NBA 2K.", headquarters: "New York, NY" },
    WBD: { description: "Warner Bros. Discovery develops and distributes film and television. Its entertainment businesses include Warner Bros., HBO and television networks such as CNN and Discovery.", headquarters: "New York, NY" },
    PARA: { description: "Paramount’s businesses have included the Paramount Pictures studio, the CBS network, cable channels and the Paramount+ streaming service.", headquarters: "New York, NY" },
    RBLX: { description: "Roblox operates a platform for user-created games and interactive experiences. Users can purchase virtual items, and eligible creators can exchange earnings for money.", headquarters: "San Mateo, CA" },
    LYV: { description: "Live Nation Entertainment promotes concerts, operates venues and works with sponsors. It provides ticketing services through Ticketmaster.", headquarters: "Beverly Hills, CA" },
    OMC: { description: "Omnicom provides advertising, media planning and buying, public relations and other marketing services. Its clients include businesses and other organizations.", headquarters: "New York, NY" },

    // Industrials
    CAT: { description: "Caterpillar makes equipment for construction, mining and power generation. It also supplies engines and industrial turbines and offers financing to customers.", headquarters: "Irving, TX" },
    BA: { description: "Boeing designs and manufactures commercial airplanes and provides aircraft services. Its defense and space businesses develop military aircraft, satellites and related systems.", headquarters: "Arlington, VA" },
    GE: { description: "GE Aerospace supplies jet engines and related technology for commercial and military aircraft. It also provides spare parts, maintenance and repair for engines in service.", headquarters: "Evendale, OH" },
    UPS: { description: "UPS provides package delivery and logistics services. It operates air and ground networks and offers freight and supply chain services to businesses.", headquarters: "Atlanta, GA" },
    HON: { description: "Honeywell supplies aerospace technology, building controls and industrial automation products. Its businesses combine physical equipment with software and related services.", headquarters: "Charlotte, NC" },
    LMT: { description: "Lockheed Martin develops aerospace and defense systems, including military aircraft, satellites, missiles and related technologies. Its customers include U.S. and allied government agencies.", headquarters: "Bethesda, MD" },
    RTX: { description: "RTX supplies aircraft engines, avionics and defense systems through Pratt & Whitney, Collins Aerospace and Raytheon. It also supports equipment already in service.", headquarters: "Arlington, VA" },
    DE: { description: "Deere & Company makes agricultural, construction and forestry machinery. It also supplies precision agriculture technology and offers financing to equipment customers.", headquarters: "Moline, IL" },
    UNP: { description: "Union Pacific runs a freight railroad across the western United States. It moves commodities, manufactured goods and shipping containers.", headquarters: "Omaha, NE" },
    FDX: { description: "FedEx provides parcel delivery, freight transportation and related services. Its operations use air and ground networks to serve domestic and international customers.", headquarters: "Memphis, TN" },
    ETN: { description: "Eaton makes equipment for distributing and protecting electrical power. It also supplies components for aircraft and vehicles.", headquarters: "Dublin, Ireland" },
    EMR: { description: "Emerson provides equipment and software for automating industrial processes. Its products include measurement instruments, control systems and valves.", headquarters: "St. Louis, MO" },
    NOC: { description: "Northrop Grumman develops aircraft, space systems, sensors and other defense technology. It supplies government and commercial customers, with many contracts from government agencies.", headquarters: "Falls Church, VA" },
    GD: { description: "General Dynamics builds submarines, ships, combat vehicles and Gulfstream business jets. It also provides technology and services for government agencies.", headquarters: "Reston, VA" },
    MMM: { description: "3M makes products for industrial, safety, transportation, electronics and consumer markets. Its brands include Scotch and Post-it.", headquarters: "St. Paul, MN" },
    // Other commonly viewed companies
    BRK: { description: "Berkshire Hathaway owns businesses in insurance, rail transportation, utilities, energy, manufacturing and retail. It also holds a portfolio of public-company investments.", headquarters: "Omaha, NE" },
    PLTR: { description: "Palantir develops software that integrates data and supports analysis and operational decisions. Its platforms serve government agencies and commercial organizations.", headquarters: "Aventura, FL" },
    CRWD: { description: "CrowdStrike provides cloud-based cybersecurity software. Its Falcon platform helps protect endpoints, cloud workloads, identities and organizational data.", headquarters: "Austin, TX" },
    PANW: { description: "Palo Alto Networks sells cybersecurity software and services for corporate networks, cloud environments and security operations.", headquarters: "Santa Clara, CA" },
    NOW: { description: "ServiceNow provides cloud software that manages workflows for IT, customer service, human resources and other parts of an organization.", headquarters: "Santa Clara, CA" },
    SNOW: { description: "Snowflake provides a cloud platform for storing, processing, sharing and analyzing data. Customers can use it across several cloud infrastructure providers.", headquarters: "Bozeman, MT" },
    MU: { description: "Micron designs and manufactures memory and storage products including DRAM and NAND. Its chips serve data center, personal computing, mobile and automotive markets.", headquarters: "Boise, ID" },
    AMAT: { description: "Applied Materials provides equipment, software and services for manufacturing semiconductors and displays. Its equipment supports steps such as deposition, etching and inspection.", headquarters: "Santa Clara, CA" },
    LRCX: { description: "Lam Research provides tools and services used to manufacture semiconductors, including equipment for depositing, etching and cleaning materials on wafers.", headquarters: "Fremont, CA" },
    KLAC: { description: "KLA provides inspection and measurement equipment and software used by semiconductor manufacturers to find defects and monitor manufacturing processes.", headquarters: "Milpitas, CA" },
    UBER: { description: "Uber operates platforms that connect riders with drivers, customers with restaurants and retailers, and shippers with freight carriers.", headquarters: "San Francisco, CA" },
    ABNB: { description: "Airbnb operates an online marketplace for short-term stays and experiences. It connects guests with hosts and earns service fees on bookings.", headquarters: "San Francisco, CA" },
    SHOP: { description: "Shopify provides commerce software and services that help merchants sell online and in stores. Its platform includes storefront tools, checkout, payments and point-of-sale products.", headquarters: "Ottawa, Canada" },
    MELI: { description: "MercadoLibre operates online marketplaces in Latin America. It also offers payments, credit and other financial services through Mercado Pago and provides shipping and fulfillment services.", headquarters: "Montevideo, Uruguay" },
    LIN: { description: "Linde produces and supplies industrial gases such as oxygen, nitrogen and hydrogen. It also builds and services facilities that produce and process gases.", headquarters: "Woking, United Kingdom" },
    GEHC: { description: "GE HealthCare makes medical imaging systems and provides software, patient monitoring and pharmaceutical diagnostics products for healthcare facilities.", headquarters: "Chicago, IL" },
    INTU: { description: "Intuit provides financial software and related services for individuals and businesses. Its products include TurboTax, QuickBooks, Credit Karma and Mailchimp.", headquarters: "Mountain View, CA" },
    ADP: { description: "ADP provides payroll, benefits administration, workforce management and other human resources services to employers.", headquarters: "Roseland, NJ" },

}

/** One symbol's written description and headquarters, or null when it is not in the list. */
export function symbolAbout(symbol: string): SymbolAbout | null {
    const raw = symbol.toUpperCase().trim().replace(/\./g, "-")
    const ticker = raw === "BRK-A" || raw === "BRK-B" ? "BRK" : raw === "GOOG" ? "GOOGL" : raw
    return Object.hasOwn(SYMBOL_ABOUT, ticker) ? SYMBOL_ABOUT[ticker] : null
}
