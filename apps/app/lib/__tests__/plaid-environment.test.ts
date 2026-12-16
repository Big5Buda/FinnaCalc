import { afterEach, expect, it, vi } from "vitest"
import { activePlaidEnvironment, getPlaidClient, isPlaidConfigured } from "../plaid"

afterEach(() => vi.unstubAllEnvs())

function env(values: Record<string, string | undefined>) {
    for (const key of ["PLAID_ENV", "PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_SECRET_SANDBOX", "PLAID_SECRET_PRODUCTION"]) {
        vi.stubEnv(key, values[key] as string)
    }
}

it("keeps Sandbox as the default only when PLAID_ENV is unset", () => {
    env({ PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret" })
    expect(activePlaidEnvironment()).toBe("sandbox")
    expect(isPlaidConfigured()).toBe(true)
})
it.each(["prod", "development", "Production2", "live"])("fails closed for an invalid PLAID_ENV %s", (value) => {
    env({ PLAID_ENV: value, PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret" })
    expect(activePlaidEnvironment()).toBeNull()
    expect(isPlaidConfigured()).toBe(false)
    expect(() => getPlaidClient()).toThrow()
})
it("accepts production with surrounding whitespace and case", () => {
    env({ PLAID_ENV: " Production ", PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret" })
    expect(activePlaidEnvironment()).toBe("production")
    expect(isPlaidConfigured("production")).toBe(true)
})
it("never reuses the active secret for the other environment", () => {
    env({ PLAID_ENV: "production", PLAID_CLIENT_ID: "client", PLAID_SECRET: "production-secret" })
    expect(isPlaidConfigured("sandbox")).toBe(false)
    expect(() => getPlaidClient("sandbox")).toThrow()
    env({ PLAID_ENV: "production", PLAID_CLIENT_ID: "client", PLAID_SECRET: "production-secret", PLAID_SECRET_SANDBOX: "sandbox-secret" })
    expect(isPlaidConfigured("sandbox")).toBe(true)
})
it("refuses two different secrets for the active environment", () => {
    env({ PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "client", PLAID_SECRET: "one", PLAID_SECRET_SANDBOX: "two" })
    expect(isPlaidConfigured()).toBe(false)
})
it("requires a client id", () => {
    env({ PLAID_SECRET: "secret" })
    expect(isPlaidConfigured()).toBe(false)
})
