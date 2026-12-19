import { describe, expect, it } from "vitest"
import { ALPACA_PAPER_TEST_BRANCH, isAlpacaPaperPreviewDestination, readAlpacaPaperPreview } from "../alpaca/config"
import { startConnect } from "../alpaca/connect"
import { getAccounts } from "../alpaca/accounts"
import { FakeAlpaca, MemoryAlpacaStore, makeDeps, request } from "./alpaca-fakes"

const branchHost = "finnacalc-app-git-codex-alpaca-paper-testing-felipe-project.vercel.app"
const callback = `https://${branchHost}/api/alpaca/connect/callback`
const owner = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const env = {
    VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: ALPACA_PAPER_TEST_BRANCH, VERCEL_BRANCH_URL: branchHost,
    ALPACA_PAPER_TEST_ENABLED: "true", ALPACA_PAPER_TEST_OWNER_ID: owner,
    ALPACA_OAUTH_CLIENT_ID: "test", ALPACA_OAUTH_CLIENT_SECRET: "test",
    ALPACA_OAUTH_REDIRECT_URI: callback, ALPACA_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    NEXT_PUBLIC_SUPABASE_URL: "https://nativeproject.supabase.co",
    ALPACA_PAPER_TEST_STORE_OWNER_ID: owner, ALPACA_PAPER_TEST_STORE_URL: "https://testproject.supabase.co",
    ALPACA_PAPER_TEST_STORE_SERVICE_ROLE_KEY: "test",
}

describe("owner-only Alpaca paper preview", () => {
    it("requires the preview environment, exact branch and host, and an owner", () => {
        expect(readAlpacaPaperPreview(callback, env)?.ownerId).toBe(owner)
        for (const changed of [
            { VERCEL_ENV: "production" }, { VERCEL_GIT_COMMIT_REF: "master" },
            { ALPACA_PAPER_TEST_ENABLED: "false" }, { ALPACA_PAPER_TEST_OWNER_ID: "user" },
            { ALPACA_PAPER_TEST_STORE_URL: "https://nativeproject.supabase.co/" },
            { ALPACA_OAUTH_REDIRECT_URI: "https://app.finnacalc.com/api/alpaca/connect/callback" },
        ]) expect(readAlpacaPaperPreview(callback, { ...env, ...changed })).toBeNull()
        expect(readAlpacaPaperPreview("https://app.finnacalc.com/api/alpaca/accounts", env)).toBeNull()
    })

    it("advertises only paper and refuses live OAuth start", async () => {
        const deps = makeDeps(new MemoryAlpacaStore(), new FakeAlpaca(), { paperTestOwner: owner })
        const accounts = await getAccounts(request("GET", "/api/alpaca/accounts", owner), deps)
        expect(await accounts.json()).toEqual({ accounts: [], notLinked: ["paper"] })
        const live = await startConnect(request("POST", "/api/alpaca/connect/start", owner, { environment: "live" }), deps)
        expect(live.status).toBe(400)
        const paper = await startConnect(request("POST", "/api/alpaca/connect/start", owner, { environment: "paper" }), deps)
        expect(new URL((await paper.json()).authorizationUrl).searchParams.get("env")).toBe("paper")
    })

    it("allows paper reads and order submissions, with live restricted to the OAuth token exchange", () => {
        expect(isAlpacaPaperPreviewDestination("https://paper-api.alpaca.markets/v2/account", "GET")).toBe(true)
        expect(isAlpacaPaperPreviewDestination("https://paper-api.alpaca.markets/v2/orders", "POST")).toBe(true)
        expect(isAlpacaPaperPreviewDestination("https://api.alpaca.markets/oauth/token", "POST")).toBe(true)
        expect(isAlpacaPaperPreviewDestination("https://api.alpaca.markets/v2/orders", "POST")).toBe(false)
        expect(isAlpacaPaperPreviewDestination("https://api.alpaca.markets/v2/account", "GET")).toBe(false)
        expect(isAlpacaPaperPreviewDestination("https://data.alpaca.markets/v2/stocks/snapshots", "GET")).toBe(false)
    })
})
