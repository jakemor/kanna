import { describe, expect, test } from "bun:test"
import { secretRequestHeading, secretRequestSummary } from "./secrets"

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
