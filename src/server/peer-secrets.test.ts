import { describe, expect, test } from "bun:test"
import { createSecretsInbox, PeerSecretsError, sealSecrets, type PeerSecretsContext } from "./peer-secrets"

const CONTEXT: PeerSecretsContext = { from: "main-mac", to: "studio", chatId: "chat-1", keys: ["STRIPE_KEY", "DB_URL"] }
/** What a key was made for. The receiver names it again when a message arrives. */
const OWNER = "request-1"
const VALUES = { STRIPE_KEY: "sk_live_4f9a2c7e", DB_URL: "postgres://user:hunter2@db.internal/app" }

function reason(run: () => unknown) {
  try {
    run()
  } catch (error) {
    if (error instanceof PeerSecretsError) return error.reason
    throw error
  }
  return "opened"
}

describe("sealing and opening", () => {
  test("what was sealed to the inbox's key opens there, and nowhere in it is a value", () => {
    const inbox = createSecretsInbox()
    const { key, expiresInMs } = inbox.issue(OWNER)
    expect(Buffer.from(key, "base64url")).toHaveLength(32)
    expect(expiresInMs).toBe(10 * 60_000)

    const sealed = sealSecrets(key, CONTEXT, VALUES)
    expect(Object.keys(sealed).sort()).toEqual(["data", "from", "iv", "key"])
    expect(sealed.key).toBe(key)
    const wire = JSON.stringify(sealed)
    for (const value of Object.values(VALUES)) {
      expect(wire).not.toContain(value)
      expect(Buffer.from(sealed.data, "base64url").toString("latin1")).not.toContain(value)
    }
    // The names are not secret, and are not in the sealed part's cleartext either.
    expect(inbox.open(sealed, CONTEXT, OWNER)).toEqual(VALUES)
  })

  test("the order the names are given in does not matter", () => {
    const inbox = createSecretsInbox()
    const sealed = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    expect(inbox.open(sealed, { ...CONTEXT, keys: ["DB_URL", "STRIPE_KEY"] }, OWNER)).toEqual(VALUES)
  })

  test("two seals of the same values share nothing", () => {
    const inbox = createSecretsInbox()
    const first = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    const second = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    expect(first.from).not.toBe(second.from)
    expect(first.data).not.toBe(second.data)
    expect(first.key).not.toBe(second.key)
  })

  test("a message opens once: the same bytes again are refused", () => {
    const inbox = createSecretsInbox()
    const sealed = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    expect(inbox.open(sealed, CONTEXT, OWNER)).toEqual(VALUES)
    expect(reason(() => inbox.open(sealed, CONTEXT, OWNER))).toBe("expired")
  })

  test("a message for another chat, machine, sender or set of names does not open", () => {
    for (const other of [
      { chatId: "chat-2" },
      { from: "other-main" },
      { to: "other-worker" },
      { keys: ["STRIPE_KEY"] },
      { keys: ["STRIPE_KEY", "DB_URL", "EXTRA"] },
      { keys: ["STRIPE_KEY", "DB_PASSWORD"] },
    ] satisfies Array<Partial<PeerSecretsContext>>) {
      const inbox = createSecretsInbox()
      const sealed = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
      expect(reason(() => inbox.open(sealed, { ...CONTEXT, ...other }, OWNER))).toBe("invalid")
      // The key is spent either way: a refused message cannot be tried against another chat.
      expect(reason(() => inbox.open(sealed, CONTEXT, OWNER))).toBe("expired")
    }
  })

  test("a key is for what it was made for: a message for another request does not open with it", () => {
    const inbox = createSecretsInbox()
    const { key } = inbox.issue("request-2")
    const sealed = sealSecrets(key, CONTEXT, VALUES)
    expect(reason(() => inbox.open(sealed, CONTEXT, OWNER))).toBe("expired")
  })

  test("a message changed on the way does not open", () => {
    const flip = (text: string) => {
      const bytes = Buffer.from(text, "base64url")
      bytes[Math.floor(bytes.length / 2)]! ^= 1
      return bytes.toString("base64url")
    }
    for (const field of ["data", "iv", "from"] as const) {
      const inbox = createSecretsInbox()
      const sealed = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
      expect(reason(() => inbox.open({ ...sealed, [field]: flip(sealed[field]) }, CONTEXT, OWNER))).toBe("invalid")
    }
    // Cut short, so not even a tag is left.
    const inbox = createSecretsInbox()
    const sealed = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    expect(reason(() => inbox.open({ ...sealed, data: "AAAA" }, CONTEXT, OWNER))).toBe("invalid")
  })

  test("a message sealed to a key the inbox never gave is refused as expired", () => {
    const inbox = createSecretsInbox()
    const elsewhere = createSecretsInbox().issue(OWNER).key
    expect(reason(() => inbox.open(sealSecrets(elsewhere, CONTEXT, VALUES), CONTEXT, OWNER))).toBe("expired")
  })

  test("a key lasts ten minutes, and a restart forgets every key", () => {
    let clock = 1_000
    const inbox = createSecretsInbox({ now: () => clock })
    const fresh = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    clock += 10 * 60_000 - 1
    expect(inbox.open(fresh, CONTEXT, OWNER)).toEqual(VALUES)

    const late = sealSecrets(inbox.issue(OWNER).key, CONTEXT, VALUES)
    clock += 10 * 60_000
    expect(reason(() => inbox.open(late, CONTEXT, OWNER))).toBe("expired")

    // A new process is a new inbox.
    const before = createSecretsInbox()
    const sealed = sealSecrets(before.issue(OWNER).key, CONTEXT, VALUES)
    expect(reason(() => createSecretsInbox().open(sealed, CONTEXT, OWNER))).toBe("expired")
  })

  test("keys nobody used do not pile up", () => {
    const inbox = createSecretsInbox()
    const first = inbox.issue(OWNER).key
    for (let index = 0; index < 64; index += 1) inbox.issue(OWNER)
    const last = inbox.issue(OWNER).key
    expect(reason(() => inbox.open(sealSecrets(first, CONTEXT, VALUES), CONTEXT, OWNER))).toBe("expired")
    expect(inbox.open(sealSecrets(last, CONTEXT, VALUES), CONTEXT, OWNER)).toEqual(VALUES)
  })

  test("what is not a sealed message, or holds what is not text, is refused", () => {
    const inbox = createSecretsInbox()
    for (const sealed of [null, {}, { key: 1, from: "a", iv: "b", data: "c" }, "text"]) {
      expect(reason(() => inbox.open(sealed, CONTEXT, OWNER))).toBe("invalid")
    }
    const numbers = sealSecrets(inbox.issue(OWNER).key, CONTEXT, { STRIPE_KEY: 7, DB_URL: "x" } as never)
    expect(reason(() => inbox.open(numbers, CONTEXT, OWNER))).toBe("invalid")
    // A key that is not a point on the curve.
    expect(() => sealSecrets("AAAA", CONTEXT, VALUES)).toThrow()
    expect(() => sealSecrets(Buffer.alloc(32).toString("base64url"), CONTEXT, VALUES)).toThrow()
  })
})
