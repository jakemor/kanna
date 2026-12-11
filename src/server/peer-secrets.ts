/**
 * How a secret's value crosses between two of the account's machines.
 *
 * It crosses in two cases, both decided elsewhere. A chat on a worker uses a
 * secret of the chat on the main machine that sent it work, for one turn
 * (`secret-chain.ts`, `peer-turn.ts`). And a chat on main imports a secret
 * from a chat it started on a worker (`ChatOrchestrator.importSecret`). This
 * file is only the envelope.
 *
 * Every peer call goes through kanna.sh's forward route (`peer-client.ts`),
 * so a value is encrypted to a key only the receiving machine holds, and
 * kanna.sh passes on bytes it cannot read. That keeps what was true before
 * any of this: a secret never reaches kanna.sh's Worker.
 *
 * The receiver makes a new X25519 key for each message and keeps its private
 * half in memory, for a few minutes and one use. The sender makes a key pair
 * of its own, and both sides derive an AES-256-GCM key from the shared secret
 * with HKDF. Nothing is written to disk on either side, so there is no
 * long-lived key to protect, and a recorded message cannot be read later (the
 * private half is gone) or accepted twice (the same reason).
 *
 * What the message is for is authenticated with it (`context`): which machine
 * sent it, which machine and chat it is for, and the names of the secrets.
 * The receiver builds that from what it sees itself, so a message moved to
 * another chat does not decrypt.
 *
 * What this does not do: prove whose key it is. kanna.sh could put its own in
 * a forwarded message. It is not pinned because that buys nothing here:
 * kanna.sh already holds every machine's proxy secret, with which it can
 * start an agent on any of them and read what is saved there. The encryption
 * is against kanna.sh seeing or logging a value in passing, not against a
 * kanna.sh that has turned on its users.
 */

import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto"

/** How long a key can be used. It is made when a value is asked for, and the answer follows in seconds. */
const KEY_TTL_MS = 10 * 60_000
/** Keys handed out and not yet used. Past this the oldest go first. */
const MAX_KEYS = 64
const KDF_INFO = Buffer.from("kanna peer secrets v1")
const GCM_TAG_BYTES = 16

/** What a sealed message is for. Authenticated with it, never sent as a claim to trust. */
export interface PeerSecretsContext {
  /** The sending machine's subdomain. */
  from: string
  /** The receiving machine's subdomain. */
  to: string
  /** The chat on the worker that the secrets are for, or come from. */
  chatId: string
  keys: string[]
}

/** The encrypted values, as they travel. All base64url. */
export interface SealedSecrets {
  /** The receiver's one-time public key this was encrypted to. */
  key: string
  /** The sender's public key, made for this message. */
  from: string
  iv: string
  /** Ciphertext, then the GCM tag. */
  data: string
}

/** Why a sealed message was refused. `expired` can pass with a new key; `invalid` cannot. */
export class PeerSecretsError extends Error {
  constructor(readonly reason: "expired" | "invalid", message: string) {
    super(message)
    this.name = "PeerSecretsError"
  }
}

function publicKeyOf(raw: string) {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw }, format: "jwk" })
}

function rawPublicKey(key: KeyObject) {
  return (key.export({ format: "jwk" }) as { x: string }).x
}

/** Both public keys go into the derivation, so the key is for this pair and no other. */
function deriveKey(privateKey: KeyObject, theirs: string, senderKey: string, recipientKey: string) {
  const shared = diffieHellman({ privateKey, publicKey: publicKeyOf(theirs) })
  const salt = Buffer.concat([Buffer.from(senderKey, "base64url"), Buffer.from(recipientKey, "base64url")])
  return Buffer.from(hkdfSync("sha256", shared, salt, KDF_INFO, 32))
}

function associatedData(context: PeerSecretsContext) {
  return Buffer.from(JSON.stringify([context.from, context.to, context.chatId, [...context.keys].sort()]))
}

/** Encrypts the values to a key the receiver made with `SecretsInbox.issue`. */
export function sealSecrets(recipientKey: string, context: PeerSecretsContext, values: Record<string, string>): SealedSecrets {
  const sender = generateKeyPairSync("x25519")
  const from = rawPublicKey(sender.publicKey)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", deriveKey(sender.privateKey, recipientKey, from, recipientKey), iv)
  cipher.setAAD(associatedData(context))
  const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final(), cipher.getAuthTag()])
  return { key: recipientKey, from, iv: iv.toString("base64url"), data: data.toString("base64url") }
}

/**
 * A machine's keys for incoming secrets: made by `issue`, each good for one
 * `open`. In memory only. A restart forgets them, which refuses whatever was
 * encrypted to them.
 */
export function createSecretsInbox(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now
  const pending = new Map<string, { privateKey: KeyObject; owner: string; expiresAt: number }>()

  return {
    /**
     * A new public key for one message. `owner` names what the key was made
     * for (a chat, a request), and `open` takes only a message for the same.
     */
    issue(owner: string) {
      for (const [key, entry] of pending) {
        if (entry.expiresAt > now() && pending.size < MAX_KEYS) break
        pending.delete(key)
      }
      const pair = generateKeyPairSync("x25519")
      const key = rawPublicKey(pair.publicKey)
      pending.set(key, { privateKey: pair.privateKey, owner, expiresAt: now() + KEY_TTL_MS })
      return { key, expiresInMs: KEY_TTL_MS }
    },

    /**
     * Decrypts a message and gives up its key, whether or not it decrypts.
     * `context` is this machine's own account of what the message is for.
     */
    open(sealed: unknown, context: PeerSecretsContext, owner: string): Record<string, string> {
      const { key, from, iv, data } = (sealed ?? {}) as Partial<Record<keyof SealedSecrets, unknown>>
      if (typeof key !== "string" || typeof from !== "string" || typeof iv !== "string" || typeof data !== "string") {
        throw new PeerSecretsError("invalid", "The encrypted secrets are incomplete.")
      }
      const entry = pending.get(key)
      pending.delete(key)
      if (!entry || entry.expiresAt <= now() || entry.owner !== owner) {
        throw new PeerSecretsError("expired", "The key these secrets were encrypted to has expired or was already used.")
      }
      let values: unknown
      try {
        const bytes = Buffer.from(data, "base64url")
        const decipher = createDecipheriv("aes-256-gcm", deriveKey(entry.privateKey, from, from, key), Buffer.from(iv, "base64url"))
        decipher.setAAD(associatedData(context))
        decipher.setAuthTag(bytes.subarray(-GCM_TAG_BYTES))
        values = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -GCM_TAG_BYTES)), decipher.final()]).toString("utf8"))
      } catch {
        // One answer for a changed message, a wrong key and a wrong context:
        // which of them it was is nothing a sender needs, or should learn.
        throw new PeerSecretsError("invalid", "The encrypted secrets could not be read: they were changed on the way, or were meant for another chat.")
      }
      const record = values && typeof values === "object" && !Array.isArray(values) ? values as Record<string, unknown> : null
      const names = record ? Object.keys(record).sort() : []
      if (!record || names.join("\n") !== [...context.keys].sort().join("\n") || names.some((name) => typeof record[name] !== "string")) {
        throw new PeerSecretsError("invalid", "The encrypted secrets do not match the names they were sent under.")
      }
      return record as Record<string, string>
    },
  }
}

export type SecretsInbox = ReturnType<typeof createSecretsInbox>
