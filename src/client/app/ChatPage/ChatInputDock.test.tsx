import { describe, expect, test } from "bun:test"
import { createRef } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatInputDock } from "./ChatInputDock"

function render(remote: { remoteMachine?: string; remoteAppUrl?: string; remoteReadOnly?: boolean }) {
  return renderToStaticMarkup(
    <ChatInputDock
      inputRef={createRef()}
      onLayoutChange={() => {}}
      chatInputRef={createRef()}
      chatInputElementRef={createRef()}
      activeChatId="peer.studio.chat-1"
      previousPrompt={null}
      hasSelectedProject
      runtimeStatus={null}
      canCancel={false}
      projectId={null}
      projectPath={null}
      projectRepoLabel={null}
      activeProvider={null}
      availableProviders={[]}
      contextWindowSnapshot={null}
      onSubmit={async () => {}}
      onCancel={() => {}}
      onEditModels={() => {}}
      oldestQueuedMessageId={null}
      onSendQueuedNow={async () => {}}
      {...remote}
    />,
  )
}

describe("ChatInputDock for a chat on another machine", () => {
  test("opened to read only, it has no composer, and links to the chat there", () => {
    const html = render({ remoteMachine: "studio", remoteAppUrl: "https://studio.kanna.sh/chat/chat-1", remoteReadOnly: true })
    expect(html).not.toContain("<textarea")
    expect(html).toContain("Runs on studio, and opens here to read only.")
    expect(html).toContain('href="https://studio.kanna.sh/chat/chat-1"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  test("without a link there, it says only where it runs", () => {
    const html = render({ remoteMachine: "studio", remoteReadOnly: true })
    expect(html).toContain("Runs on studio")
    expect(html).not.toContain("Open on studio")
  })
})
