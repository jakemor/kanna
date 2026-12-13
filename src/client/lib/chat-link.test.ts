import { describe, expect, test } from "bun:test"
import type { CloudMachineSummary } from "../../shared/cloud-api"
import { chatLinkUrl, type ChatLinkContext } from "./chat-link"

function machine(subdomain: string): CloudMachineSummary {
  return { subdomain, name: subdomain, appOrigin: `https://${subdomain}.kanna.sh`, online: true, lastSeenAt: null }
}

const fleet = [machine("mac"), machine("devbox")]

function context(overrides: Partial<ChatLinkContext> = {}): ChatLinkContext {
  return {
    pageOrigin: "http://localhost:3210",
    pageHost: "localhost:3210",
    machines: [],
    thisMachine: null,
    showingMachine: null,
    ...overrides,
  }
}

describe("chatLinkUrl", () => {
  test("off Kanna Cloud, the page's own origin", () => {
    expect(chatLinkUrl({ chatId: "chat-1" }, context())).toBe("http://localhost:3210/chat/chat-1")
  })

  test("a paired machine on localhost links to its Cloud URL", () => {
    expect(chatLinkUrl({ chatId: "chat-1" }, context({ machines: fleet, thisMachine: "mac" })))
      .toBe("https://mac.kanna.sh/chat/chat-1")
  })

  test("a kanna.sh page links to the machine it is on", () => {
    const page = context({ pageOrigin: "https://devbox.kanna.sh", pageHost: "devbox.kanna.sh", machines: fleet })
    expect(chatLinkUrl({ chatId: "chat-1" }, page)).toBe("https://devbox.kanna.sh/chat/chat-1")
  })

  test("Kanna for Mac links to the machine its window shows", () => {
    expect(chatLinkUrl({ chatId: "chat-1" }, context({ machines: fleet, thisMachine: "mac", showingMachine: "devbox" })))
      .toBe("https://devbox.kanna.sh/chat/chat-1")
  })

  test("an unpaired Mac in Kanna for Mac falls back to the page's origin", () => {
    expect(chatLinkUrl({ chatId: "chat-1" }, context({ machines: fleet })))
      .toBe("http://localhost:3210/chat/chat-1")
  })

  test("a chat running on another machine links to it there", () => {
    const row = { chatId: "mirror-1", remoteMachine: "devbox", remoteChatId: "worker-9" }
    expect(chatLinkUrl(row, context({ machines: fleet, thisMachine: "mac" })))
      .toBe("https://devbox.kanna.sh/chat/worker-9")
  })

  test("a remote chat that has not started there yet links to its copy here", () => {
    const row = { chatId: "mirror-1", remoteMachine: "devbox" }
    expect(chatLinkUrl(row, context({ machines: fleet, thisMachine: "mac" })))
      .toBe("https://mac.kanna.sh/chat/mirror-1")
  })

  test("a remote chat on a machine missing from the Fleet list links to its copy here", () => {
    const row = { chatId: "mirror-1", remoteMachine: "gone", remoteChatId: "worker-9" }
    expect(chatLinkUrl(row, context({ machines: fleet, thisMachine: "mac" })))
      .toBe("https://mac.kanna.sh/chat/mirror-1")
  })

  test("escapes the chat id and drops a trailing slash on the origin", () => {
    expect(chatLinkUrl({ chatId: "a/b" }, context({ pageOrigin: "http://localhost:3210/" })))
      .toBe("http://localhost:3210/chat/a%2Fb")
  })
})
