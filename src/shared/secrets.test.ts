import { describe, expect, test } from "bun:test"
import { parseSecretLabel, secretRequestHeading, secretRequestSummary } from "./secrets"

describe("secretRequestHeading", () => {
  test("a title is the heading and the reason is the detail", () => {
    expect(secretRequestHeading({ title: " Cloudflare API token for kanna-site ", reason: "The Worker's token was revoked." }))
      .toEqual({ title: "Cloudflare API token for kanna-site", detail: "The Worker's token was revoked." })
    expect(secretRequestHeading({ title: "Stripe key" })).toEqual({ title: "Stripe key", detail: "" })
  })

  test("an old reason-only request heads with its first sentence", () => {
    expect(secretRequestHeading({ reason: "To create the Google OAuth app." }))
      .toEqual({ title: "To create the Google OAuth app", detail: "" })
    expect(secretRequestHeading({ reason: "Deploy to Fly. The token goes to flyctl v1.2 only." }))
      .toEqual({ title: "Deploy to Fly", detail: "The token goes to flyctl v1.2 only." })
    // Dots inside a name or version don't end the sentence.
    expect(secretRequestHeading({ reason: "Set up kanna.sh v1.2 sign-in." }).title).toBe("Set up kanna.sh v1.2 sign-in")
  })

  test("a first sentence too long for a heading splits at its colon", () => {
    const reason = "Kanna Cloud can't create tunnels for anyone: Cloudflare has rejected the Worker's API token since Nov 14. Saving a new token here means: I check it against Cloudflare with read-only calls."
    expect(secretRequestHeading({ reason })).toEqual({
      title: "Kanna Cloud can't create tunnels for anyone",
      detail: "Cloudflare has rejected the Worker's API token since Nov 14. Saving a new token here means: I check it against Cloudflare with read-only calls.",
    })
    // A short one keeps its colon.
    expect(secretRequestHeading({ reason: "Fly: deploy token." }).title).toBe("Fly: deploy token")
  })

  test("nothing at all is an empty heading", () => {
    expect(secretRequestHeading({})).toEqual({ title: "", detail: "" })
  })
})

describe("secretRequestSummary", () => {
  test("joins heading and detail as one sentence run", () => {
    expect(secretRequestSummary({ title: "Stripe key", reason: "For the charges test." })).toBe("Stripe key. For the charges test.")
    expect(secretRequestSummary({ title: "Stripe key" })).toBe("Stripe key")
    expect(secretRequestSummary({ reason: "Deploy to Fly. Token only." })).toBe("Deploy to Fly. Token only.")
  })
})

// `SecretLabelTests` in the iOS app has the same cases: keep the two alike.
describe("parseSecretLabel", () => {
  test("a _ makes it a name, put into the form a name takes", () => {
    expect(parseSecretLabel("STRIPE_KEY")).toEqual({ kind: "name", key: "STRIPE_KEY", changed: false })
    expect(parseSecretLabel(" STRIPE_KEY ")).toEqual({ kind: "name", key: "STRIPE_KEY", changed: false })
    expect(parseSecretLabel("stripe_key")).toEqual({ kind: "name", key: "STRIPE_KEY", changed: true })
    expect(parseSecretLabel("my stripe-live_key")).toEqual({ kind: "name", key: "MY_STRIPE_LIVE_KEY", changed: true })
    expect(parseSecretLabel("_2FA_seed")).toEqual({ kind: "name", key: "FA_SEED", changed: true })
    expect(parseSecretLabel("clé api_2")).toEqual({ kind: "name", key: "CL_API_2", changed: true })
  })

  test("without one it is a description, for the agent to name", () => {
    expect(parseSecretLabel("OpenAI key  for staging\n")).toEqual({ kind: "description", description: "OpenAI key for staging" })
    expect(parseSecretLabel("STRIPEKEY")).toEqual({ kind: "description", description: "STRIPEKEY" })
  })

  test("nothing usable is refused", () => {
    expect(parseSecretLabel("  ").kind).toBe("invalid")
    expect(parseSecretLabel("_").kind).toBe("invalid")
    expect(parseSecretLabel("1_2").kind).toBe("invalid")
    expect(parseSecretLabel("a".repeat(201)).kind).toBe("invalid")
    expect(parseSecretLabel(`A_${"B".repeat(127)}`).kind).toBe("invalid")
  })
})
