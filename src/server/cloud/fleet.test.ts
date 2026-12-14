import { describe, expect, test } from "bun:test"
import type { CloudIdentity } from "./identity"
import { createFleetCache } from "./fleet"

const IDENTITY = {
  controlUrl: "http://cp/api/cloud",
  machineToken: "machine-token",
  subdomain: "my-mac",
} as CloudIdentity

const MACHINE = {
  subdomain: "my-studio",
  name: "Studio",
  appOrigin: "https://my-studio.kanna.sh",
  online: true,
  lastSeenAt: 1,
}

describe("createFleetCache", () => {
  test("asks the control plane with the machine token, then caches", async () => {
    const calls: Array<{ url: string; auth: string | null }> = []
    let clock = 0
    const fleet = createFleetCache({
      now: () => clock,
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, auth: new Headers(init.headers).get("authorization") })
        return Response.json({ self: "my-mac", machines: [MACHINE] })
      }) as unknown as typeof fetch,
    })

    expect(await fleet.get(IDENTITY)).toEqual({ self: "my-mac", machines: [MACHINE] })
    await fleet.get(IDENTITY)
    expect(calls).toEqual([{ url: "http://cp/api/cloud/fleet", auth: "Bearer machine-token" }])

    clock = 20_000
    await fleet.get(IDENTITY)
    expect(calls).toHaveLength(2)
  })

  test("unpaired is empty; a failing control plane still names this machine", async () => {
    const fleet = createFleetCache({
      fetchImpl: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    })
    expect(await fleet.get(null)).toEqual({ self: null, machines: [] })
    expect(await fleet.get(IDENTITY)).toEqual({ self: "my-mac", machines: [], unavailable: true })
  })

  test("a failed fetch is never cached as an empty list: the last good one stays, and is asked about again soon", async () => {
    let clock = 0
    let fail = false
    let calls = 0
    const fleet = createFleetCache({
      now: () => clock,
      fetchImpl: (async () => {
        calls += 1
        return fail ? new Response("down", { status: 503 }) : Response.json({ self: "my-mac", machines: [MACHINE] })
      }) as unknown as typeof fetch,
    })
    expect((await fleet.get(IDENTITY)).machines).toEqual([MACHINE])
    fail = true
    clock = 20_000
    expect(await fleet.get(IDENTITY)).toEqual({ self: "my-mac", machines: [MACHINE] })
    // Within the short retry, the kept list; then kanna.sh again.
    clock = 21_000
    await fleet.get(IDENTITY)
    expect(calls).toBe(2)
    clock = 23_000
    fail = false
    await fleet.get(IDENTITY)
    expect(calls).toBe(3)

    // With nothing kept, every call asks: a guess is not cached.
    const cold = createFleetCache({ fetchImpl: (async () => { calls += 1; return new Response("down", { status: 500 }) }) as unknown as typeof fetch })
    calls = 0
    await cold.get(IDENTITY)
    await cold.get(IDENTITY)
    expect(calls).toBe(2)
  })

  test("a fetch started before invalidate() cannot write its list back", async () => {
    let release!: (response: Response) => void
    let calls = 0
    const fleet = createFleetCache({
      fetchImpl: (async () => {
        calls += 1
        if (calls === 1) return new Promise<Response>((resolve) => { release = resolve })
        return Response.json({ self: "my-mac", machines: [] })
      }) as unknown as typeof fetch,
    })
    const stale = fleet.get(IDENTITY)
    fleet.invalidate()
    // A new question does not join the stale one.
    expect(await fleet.get(IDENTITY)).toEqual({ self: "my-mac", machines: [] })
    release(Response.json({ self: "my-mac", machines: [{ ...MACHINE, main: true }] }))
    await stale
    expect(await fleet.get(IDENTITY)).toEqual({ self: "my-mac", machines: [] })
    expect(calls).toBe(2)
  })

  test("the in-flight fetch is one machine token's: a re-pair asks again", async () => {
    const tokens: Array<string | null> = []
    const fleet = createFleetCache({
      fetchImpl: (async (_url: string, init: RequestInit) => {
        tokens.push(new Headers(init.headers).get("authorization"))
        return Response.json({ self: "my-mac", machines: [] })
      }) as unknown as typeof fetch,
    })
    await Promise.all([fleet.get(IDENTITY), fleet.get({ ...IDENTITY, machineToken: "new-token" } as CloudIdentity)])
    expect(tokens).toEqual(["Bearer machine-token", "Bearer new-token"])
  })
})
