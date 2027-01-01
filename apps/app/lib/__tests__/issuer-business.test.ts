import { expect, it } from "vitest"
import { issuerBusiness } from "../investing/issuer-business"

it("describes what an issuer sells before using a classification", () => {
    expect(issuerBusiness("0001158449", "5531")).toContain("replacement parts, batteries")
    expect(issuerBusiness(null, "5531")).toContain("automotive parts")
})

it("omits broad classifications that cannot describe the business", () => {
    expect(issuerBusiness(null, "5900")).toBeNull()
    expect(issuerBusiness("missing", "7389")).toBeNull()
})
