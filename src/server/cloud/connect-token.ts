/**
 * Short-lived WebSocket connect tokens. Minted by /api/cloud/ws-endpoint for
 * proxied requests; validated on the /ws upgrade that arrives directly on
 * the tunnel. In-memory only — a machine restart invalidates them, and the
 * client just re-fetches the endpoint on reconnect.
 *
 * Each opens one socket. The token rides in the URL's query, where a log or
 * a proxy between the browser and the machine can keep it, and every client
 * asks for a new one before each connect, so a second use is someone else's.
 *
 * A token minted for the account's main machine (kanna.sh asked on its
 * behalf, `PEER_CALLER_HEADER`) carries that caller. Its socket is read-only
 * and lives for a lease counted from the mint (ws-router.ts, `peer`), so the
 * grant travels with the token from the mint to the socket.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"

export const CONNECT_TOKEN_TTL_MS = 60_000

/** What a spent token opens: a browser's full socket, or main's read-only one. */
export interface ConnectGrant {
  /** The main machine the token was minted for. Absent on a browser's token. */
  peerCaller?: string
  mintedAt: number
}

export interface ConnectTokenManager {
  mint(grant?: { peerCaller?: string }): { token: string; expiresInMs: number }
  /** The token's grant, once: a token that validates is spent. Null for anything else. */
  validate(token: string): ConnectGrant | null
}

export interface ConnectTokenDeps {
  now?: () => number
  ttlMs?: number
}

export function createConnectTokenManager(deps: ConnectTokenDeps = {}): ConnectTokenManager {
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? CONNECT_TOKEN_TTL_MS
  const tokens = new Map<string, ConnectGrant>()

  function sweep() {
    const current = now()
    for (const [token, grant] of tokens) {
      if (grant.mintedAt + ttlMs <= current) {
        tokens.delete(token)
      }
    }
  }

  return {
    mint(grant) {
      sweep()
      const token = randomBytes(32).toString("base64url")
      tokens.set(token, { ...(grant?.peerCaller ? { peerCaller: grant.peerCaller } : {}), mintedAt: now() })
      return { token, expiresInMs: ttlMs }
    },

    validate(candidate: string) {
      sweep()
      if (!candidate) return null
      const candidateBuffer = Buffer.from(candidate)
      // Compare against every live token timing-safely so a miss and a hit
      // cost the same per entry (the map stays tiny: 60s TTL).
      let matched: string | null = null
      for (const token of tokens.keys()) {
        const tokenBuffer = Buffer.from(token)
        if (
          tokenBuffer.length === candidateBuffer.length &&
          timingSafeEqual(tokenBuffer, candidateBuffer)
        ) {
          matched = token
        }
      }
      if (matched === null) return null
      const grant = tokens.get(matched)!
      tokens.delete(matched)
      return grant
    },
  }
}
