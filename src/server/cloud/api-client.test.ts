import { describe, expect, test } from "bun:test"
import { CLOUD_CONTROL_URL_ENV_VAR, DEFAULT_CLOUD_CONTROL_URL } from "../../shared/cloud-api"
import { CloudApiError, createCloudApiClient, resolveControlUrl } from "./api-client"

function fakeFetch(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    return handler(url, init ?? {})
  }) as typeof fetch
  return { fetchImpl, calls }
}

const PAIR_RESPONSE = {
  machineToken: "mt",
  proxySecret: "ps",
  subdomain: "my-mac",
  appOrigin: "https://my-mac.kanna.sh",
  tunnelToken: "connector-token",
  tunnelHost: "tun-m1.kanna.sh",
}

describe("resolveControlUrl", () => {
  test("explicit > env > default, trailing slash stripped", () => {
    expect(resolveControlUrl(undefined, {})).toBe(DEFAULT_CLOUD_CONTROL_URL)
    expect(resolveControlUrl(undefined, { [CLOUD_CONTROL_URL_ENV_VAR]: "http://x/api/" })).toBe("http://x/api")
    expect(resolveControlUrl("http://y/api/", { [CLOUD_CONTROL_URL_ENV_VAR]: "http://x/api" })).toBe("http://y/api")
  })
})

describe("cloud api client", () => {
  test("pair posts the code and returns credentials", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json(PAIR_RESPONSE))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    const result = await client.pair("ABC123", "My MBP")
    expect(result).toEqual(PAIR_RESPONSE)
    expect(calls[0].url).toBe("http://cp/api/cloud/pair")
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      pairingCode: "ABC123",
      machineName: "My MBP",
    })
  })

  test("pair surfaces 404/410 with server message", async () => {
    const { fetchImpl } = fakeFetch(() =>
      Response.json({ error: "Pairing code expired" }, { status: 410 }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    try {
      await client.pair("STALE")
      throw new Error("expected pair to throw")
    } catch (error) {
      expect(error).toBeInstanceOf(CloudApiError)
      expect((error as CloudApiError).status).toBe(410)
      expect((error as CloudApiError).message).toBe("Pairing code expired")
    }
  })

  test("pair rejects incomplete responses (e.g. missing tunnel credentials)", async () => {
    const { fetchImpl } = fakeFetch(() => Response.json({
      machineToken: "mt",
      proxySecret: "ps",
      subdomain: "s",
      appOrigin: "https://s.kanna.sh",
      // tunnelToken / tunnelHost missing
    }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })
    await expect(client.pair("ABC")).rejects.toThrow("incomplete pair response")
  })

  test("heartbeat sends the bearer token and local service", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ ok: true }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    await client.heartbeat("token", { localUrl: "http://localhost:3210" })
    expect(calls[0].url).toBe("http://cp/api/cloud/heartbeat")
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer token")
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ localUrl: "http://localhost:3210" })
  })

  test("heartbeat answers with the tunnel host the control plane names", async () => {
    const { fetchImpl } = fakeFetch(() => Response.json({ ok: true, tunnelHost: "tun-m1.kanna-tunnel.com" }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })
    expect(await client.heartbeat("token", { localUrl: "http://localhost:3210" })).toEqual({
      ok: true,
      tunnelHost: "tun-m1.kanna-tunnel.com",
    })
  })

  test("a heartbeat answered without a host, or without JSON, still landed", async () => {
    for (const answer of [() => Response.json({ ok: true }), () => new Response("ok"), () => Response.json({ ok: true, tunnelHost: 7 })]) {
      const { fetchImpl } = fakeFetch(answer)
      const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })
      expect(await client.heartbeat("token", { localUrl: "http://localhost:3210" })).toEqual({ ok: true })
    }
  })

  test("heartbeat surfaces 401 (revoked machine)", async () => {
    const { fetchImpl } = fakeFetch(() => Response.json({ error: "Unauthorized" }, { status: 401 }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    try {
      await client.heartbeat("gone", { localUrl: "http://localhost:3210" })
      throw new Error("expected heartbeat to throw")
    } catch (error) {
      expect((error as CloudApiError).status).toBe(401)
    }
  })

  test("a heartbeat the control plane never answers rejects at the request deadline", async () => {
    const signals: AbortSignal[] = []
    // Accepts the request and never responds; only an abort settles it.
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal
        signals.push(signal)
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })) as typeof fetch
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud", requestTimeoutMs: 30 })

    const started = Date.now()
    await expect(client.heartbeat("token", { localUrl: "http://localhost:3210" })).rejects.toThrow(
      "control plane /heartbeat timed out after 0.03s",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(signals[0].aborted).toBe(true)
  })

  test("every request carries a deadline signal", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ ok: true }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    await client.markOffline("token")
    await client.removeMachine("token")
    await client.heartbeat("token", { localUrl: "http://localhost:3210" })
    expect(calls.map((call) => call.init.signal instanceof AbortSignal)).toEqual([true, true, true])
  })

  test("a caller's abort cancels the heartbeat and is reported as an abort, not a timeout", async () => {
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })) as typeof fetch
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })
    const controller = new AbortController()

    const pending = client.heartbeat("token", { localUrl: "http://localhost:3210" }, { signal: controller.signal })
    controller.abort(new Error("supervisor stopped"))
    await expect(pending).rejects.toThrow("supervisor stopped")
  })

  test("markOffline posts with the bearer token", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ ok: true }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    await client.markOffline("token")
    expect(calls[0].url).toBe("http://cp/api/cloud/offline")
    expect(calls[0].init.method).toBe("POST")
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer token")
  })

  test("removeMachine issues DELETE", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ ok: true }))
    const client = createCloudApiClient({ fetchImpl, controlUrl: "http://cp/api/cloud" })

    await client.removeMachine("token")
    expect(calls[0].url).toBe("http://cp/api/cloud/machine")
    expect(calls[0].init.method).toBe("DELETE")
  })
})
