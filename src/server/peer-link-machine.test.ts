import { describe, expect, test } from "bun:test"
import { peerLinkChatId } from "./peer-handler"
import { linkChatMachine, shownChatTitle } from "./peer-link-machine"

describe("linkChatMachine", () => {
  test("a link chat made with peerMachine names it, and keeps its title", () => {
    const chat = { id: "any-id", title: "main-mac", peerMachine: "main-mac" }
    expect(linkChatMachine(chat)).toBe("main-mac")
    expect(shownChatTitle(chat)).toBe("main-mac")
  })

  test("a 0.92.0 link chat is read from its title, and shown without the prefix", () => {
    for (const generation of [0, 3]) {
      const chat = { id: peerLinkChatId("main-mac", generation), title: "Peer: main-mac" }
      expect(linkChatMachine(chat)).toBe("main-mac")
      expect(shownChatTitle(chat)).toBe("main-mac")
    }
  })

  test("a chat the user titled like one is left alone", () => {
    const chat = { id: "3f1c2b9e-0000-4000-8000-000000000000", title: "Peer: main-mac" }
    expect(linkChatMachine(chat)).toBeUndefined()
    expect(shownChatTitle(chat)).toBe("Peer: main-mac")
    // Another caller's link id does not vouch for this title.
    expect(linkChatMachine({ id: peerLinkChatId("studio", 0), title: "Peer: main-mac" })).toBeUndefined()
  })
})
