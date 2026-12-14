import { describe, expect, test } from "bun:test"
import { createConnectTokenManager } from "./connect-token"

describe("connect tokens", () => {
  test("minted tokens validate until the TTL, then expire", () => {
    let currentTime = 1_000
    const manager = createConnectTokenManager({ now: () => currentTime, ttlMs: 60_000 })

    const { token, expiresInMs } = manager.mint()
    expect(expiresInMs).toBe(60_000)

    currentTime += 59_999
    expect(manager.validate(token)).not.toBeNull()

    const late = manager.mint().token
    currentTime += 60_001
    expect(manager.validate(late)).toBeNull()
  })

  test("a token opens one socket: the second use is refused", () => {
    const manager = createConnectTokenManager()
    const { token } = manager.mint()
    expect(manager.validate(token)).not.toBeNull()
    expect(manager.validate(token)).toBeNull()
    // Spending one leaves the others.
    const other = manager.mint().token
    expect(manager.validate(other)).not.toBeNull()
  })

  test("unknown and empty tokens are rejected", () => {
    const manager = createConnectTokenManager()
    manager.mint()
    expect(manager.validate("not-a-token")).toBeNull()
    expect(manager.validate("")).toBeNull()
  })

  test("multiple live tokens all validate", () => {
    const manager = createConnectTokenManager()
    const first = manager.mint().token
    const second = manager.mint().token
    expect(manager.validate(first)).not.toBeNull()
    expect(manager.validate(second)).not.toBeNull()
    expect(first).not.toBe(second)
  })

  test("a token minted for the main machine carries its caller to the socket", () => {
    let currentTime = 5_000
    const manager = createConnectTokenManager({ now: () => currentTime })
    const peer = manager.mint({ peerCaller: "main-mbp" }).token
    const browser = manager.mint().token
    currentTime += 10
    expect(manager.validate(peer)).toEqual({ peerCaller: "main-mbp", mintedAt: 5_000 })
    expect(manager.validate(browser)).toEqual({ mintedAt: 5_000 })
  })
})
