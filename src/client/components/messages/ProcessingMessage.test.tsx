import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ProcessingMessage } from "./ProcessingMessage"

describe("ProcessingMessage", () => {
  test("waiting on a subagent is a line of words that shimmers, with no spinner before it", () => {
    const html = renderToStaticMarkup(<ProcessingMessage status="waiting_on_subagent" waitingOn={{ chats: 2, agents: 0 }} />)
    expect(html).toContain("Waiting on 2 chats")
    // Jake's wording, with no dots after it.
    expect(html).not.toContain("Waiting on 2 chats.")
    expect(html).toContain("kanna-shiny-track")
    expect(html).not.toContain("animate-spin")
    expect(html).not.toContain("<svg")
  })

  test("a line that counts chats is a button for the list of them", () => {
    const line = (waitingOn: { chats: number; agents: number }, onOpenChats?: () => void) => (
      renderToStaticMarkup(<ProcessingMessage status="waiting_on_subagent" waitingOn={waitingOn} onOpenChats={onOpenChats} />)
    )
    const html = line({ chats: 1, agents: 0 }, () => {})
    expect(html).toContain('<button type="button"')
    expect(html).toContain('aria-label="Waiting on 1 chat. Show delegated chats"')
    expect(html).toContain("focus-visible:ring-2")
    expect(html).toContain("kanna-shiny-track")
    expect(line({ chats: 2, agents: 1 }, () => {})).toContain("<button")
    // Nowhere to go: no list on this page.
    expect(line({ chats: 1, agents: 0 })).not.toContain("<button")
  })

  test("a line with no chat to count stays words: the provider's own agents have no list", () => {
    const agents = renderToStaticMarkup(<ProcessingMessage status="waiting_on_subagent" waitingOn={{ chats: 0, agents: 2 }} onOpenChats={() => {}} />)
    expect(agents).toContain("Waiting on 2 agents")
    expect(agents).not.toContain("<button")
    expect(renderToStaticMarkup(<ProcessingMessage status="waiting_on_subagent" onOpenChats={() => {}} />)).not.toContain("<button")
  })

  test("says what it can when the count has not come", () => {
    expect(renderToStaticMarkup(<ProcessingMessage status="waiting_on_subagent" />)).toContain("Waiting on chats")
  })

  test("a turn of the chat's own keeps its spinner", () => {
    const html = renderToStaticMarkup(<ProcessingMessage status="running" />)
    expect(html).toContain("Running...")
    expect(html).toContain("animate-spin")
  })
})
