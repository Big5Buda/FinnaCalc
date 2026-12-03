import { readFileSync, lstatSync } from "node:fs"
import { createServer } from "node:https"
import { networkInterfaces } from "node:os"
import { isIPv4 } from "node:net"
import { pathToFileURL } from "node:url"
import { alpacaPaperFeed } from "./alpaca.mjs"
import { screen } from "./screener.mjs"

const path = "/api/private-screener"
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const headers = {
    "Cache-Control": "private, no-store",
    Vary: "Authorization",
    "X-Finna-Market-Source": "alpaca-paper-screener-v1",
}

export function verifiedOwner(env, fetcher = fetch) {
    const owner = env.FINNA_SCREENER_OWNER_ID?.trim().toLowerCase()
    const anon = env.FINNA_SCREENER_SUPABASE_ANON_KEY?.trim()
    const url = URL.parse(env.FINNA_SCREENER_SUPABASE_URL ?? "")
    if (!owner || !uuid.test(owner) || !anon || !url || url.protocol !== "https:"
        || !/^[a-z0-9]+\.supabase\.co$/.test(url.hostname) || url.port || url.username || url.password
        || url.pathname !== "/" || url.search || url.hash) throw new Error("Configure the private Screener owner and Supabase project.")
    url.pathname = "/auth/v1/user"
    return async authorization => {
        try {
            const result = await fetcher(url, {
                method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
                headers: { Authorization: authorization, apikey: anon },
            })
            if (!result.ok) return false
            const user = await result.json()
            return typeof user?.id === "string" && user.id.toLowerCase() === owner
        } catch { return false }
    }
}

export function privateScreenerHandler({ verify, feed, clock = Date.now }) {
    const json = (body, status = 200) => Response.json(body, { status, headers })
    return async (method, target, authorization) => {
        if (typeof target !== "string" || target !== path && !target.startsWith(path + "?")) {
            return json({ error: "Not found." }, 404)
        }
        if (method !== "GET") return json({ error: "Method unavailable." }, 405)
        if (target.length > 2048) return json({ error: "Screener request is too large." }, 400)
        if (typeof authorization !== "string" || authorization.length > 8192
            || !/^Bearer [\w.-]+$/.test(authorization)) return json({ error: "Sign in as the owner to use the private Screener." }, 401)
        if (!await verify(authorization)) return json({ error: "Owner access is required for the private Screener." }, 403)
        if (!feed) return json({ error: "The private server needs Alpaca paper credentials." }, 503)
        try {
            return json(await screen(new URL(target, "https://localhost").searchParams, feed, clock()))
        } catch {
            return json({ error: "Alpaca paper data is unavailable." }, 502)
        }
    }
}

function listener(env) {
    const host = env.FINNA_SCREENER_HOST ?? ""
    const port = Number(env.FINNA_SCREENER_PORT ?? "3051")
    const [first, second] = host.split(".").map(Number)
    const privateAddress = isIPv4(host) && (first === 10 || (first === 172 && second >= 16 && second <= 31)
        || (first === 192 && second === 168))
    if (!privateAddress || !Object.values(networkInterfaces()).flat().some(nic => nic?.address === host)
        || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Configure a local private IPv4 listener.")
    const certificate = env.FINNA_SCREENER_TLS_CERT_FILE
    const key = env.FINNA_SCREENER_TLS_KEY_FILE
    if (!certificate || !key) throw new Error("Configure the private Screener TLS files.")
    const stat = lstatSync(key)
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
        throw new Error("The Screener TLS private key must belong to the current user and be private.")
    }
    return { host, port, cert: readFileSync(certificate), key: readFileSync(key) }
}

function start(env = process.env) {
    if (env.VERCEL || env.K_SERVICE || env.AWS_LAMBDA_FUNCTION_NAME) throw new Error("The private Screener must run on the owner’s LAN.")
    const { host, port, cert, key } = listener(env)
    const respond = privateScreenerHandler({ verify: verifiedOwner(env), feed: alpacaPaperFeed(env) })
    const server = createServer({ cert, key, minVersion: "TLSv1.2", maxHeaderSize: 16384 }, async (request, response) => {
        try {
            const result = await respond(request.method, request.url, request.headers.authorization)
            response.writeHead(result.status, Object.fromEntries(result.headers))
            response.end(await result.text())
        } catch {
            response.writeHead(503, headers).end()
        }
    })
    server.on("error", () => { console.error("The private Screener could not open its local TLS listener."); process.exitCode = 1 })
    server.listen(port, host, () => console.log("Private Screener TLS listener ready."))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try { start() }
    catch { console.error("Private Screener configuration is unavailable."); process.exitCode = 1 }
}
