import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import type { AlpacaEnvironment } from "./config"

/**
 * Access tokens and authorization codes are stored as AES-256-GCM ciphertext.
 * The additional authenticated data binds each ciphertext to its purpose, so a
 * row copied to another user, environment or attempt fails to decrypt instead
 * of granting access.
 */
const VERSION = "v1"

/** Purpose-bound AAD strings. A token is bound to its user and environment;
 * an authorization code is bound to the attempt that received it. */
export function tokenPurpose(userId: string, environment: AlpacaEnvironment): string {
    return `alpaca-token:${userId}:${environment}`
}
export function codePurpose(attemptId: string): string {
    return `alpaca-code:${attemptId}`
}

export function encryptSecret(key: Buffer, purpose: string, plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(Buffer.from(purpose, "utf8"))
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${VERSION}:${Buffer.concat([iv, tag, body]).toString("base64url")}`
}

/** Returns null for anything that does not authenticate under `purpose`. */
export function decryptSecret(key: Buffer, purpose: string, stored: string): string | null {
    try {
        const [version, payload, extra] = stored.split(":")
        if (version !== VERSION || !payload || extra !== undefined) return null
        const raw = Buffer.from(payload, "base64url")
        if (raw.length < 29) return null
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12))
        decipher.setAAD(Buffer.from(purpose, "utf8"))
        decipher.setAuthTag(raw.subarray(12, 28))
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
    } catch {
        return null
    }
}

export function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex")
}

/** 256-bit OAuth state, URL-safe. Only its hash is stored. */
export function newOAuthState(): string {
    return randomBytes(32).toString("base64url")
}
