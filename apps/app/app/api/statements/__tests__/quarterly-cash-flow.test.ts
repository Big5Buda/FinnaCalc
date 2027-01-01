import { expect, it, vi } from "vitest"
import type { NextRequest } from "next/server"

const { secJson } = vi.hoisted(() => ({ secJson: vi.fn() }))
vi.mock("next/server", () => ({ NextResponse: Response }))
vi.mock("@/lib/sec", () => ({
    cikFor: async () => ({ status: "ok", data: "0000000123" }),
    secJson,
    reportOf: (value: unknown) => value,
    OK: { status: "ok", reason: null },
}))
import { GET } from "../route"

function fact(start: string, end: string, val: number, fp: string, filed: string) {
    return { start, end, val, fp, filed, accn: filed,
        form: fp === "FY" ? "10-K" : "10-Q", fy: Number(end.slice(0, 4)) }
}

it("uses same fiscal year cumulative cash flows and includes newly filed quarters", async () => {
    const fy2025 = [
        fact("2025-01-01", "2025-03-31", 20, "Q1", "2025-05-01"),
        fact("2025-04-01", "2025-06-30", 30, "Q2", "2025-08-01"),
        fact("2025-07-01", "2025-09-30", 50, "Q3", "2025-11-01"),
        fact("2025-01-01", "2025-12-31", 180, "FY", "2026-02-01"),
        fact("2026-01-01", "2026-03-31", 70, "Q1", "2026-05-01"),
    ]
    secJson.mockResolvedValue({ status: "ok", data: { cik: 123, facts: { "us-gaap": {
        Revenues: { units: { USD: fy2025 } },
        NetCashProvidedByUsedInOperatingActivities: { units: { USD: [
            fy2025[0],
            fact("2025-01-01", "2025-06-30", 60, "Q2", "2025-08-01"),
            fact("2025-01-01", "2025-09-30", 100, "Q3", "2025-11-01"),
            fy2025[3], fy2025[4],
        ] } },
        PaymentsToAcquirePropertyPlantAndEquipment: { units: { EUR: fy2025 } },
    } } } })
    const request = { nextUrl: new URL("https://example.org/?symbol=FIXTURE") } as NextRequest
    const result = await (await GET(request)).json()
    expect(result.quarters.map((quarter: { label: string }) => quarter.label))
        .toEqual(["FY2025 Q1", "FY2025 Q2", "FY2025 Q3", "FY2025 Q4", "FY2026 Q1"])
    const cash = result.quarterlyStatements.find((statement: { name: string }) => statement.name === "Cash flow")
    expect(cash.rows).toEqual([{ label: "Operating cash flow", values: [20, 40, 40, 80, 70] }])
})
