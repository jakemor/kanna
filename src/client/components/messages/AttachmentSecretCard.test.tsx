import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { ChatAttachment } from "../../../shared/types"
import { UserMessageAttachments } from "./UserMessage"

const chip = (secret: NonNullable<ChatAttachment["secret"]>): ChatAttachment => ({
  id: "s1", kind: "secret", displayName: secret.description ?? secret.key ?? "", absolutePath: "", relativePath: "", contentUrl: "", mimeType: "", size: 0, secret,
})

describe("a sent message's secrets", () => {
  test("show a name or a description, and nothing to open", () => {
    const html = renderToStaticMarkup(<UserMessageAttachments attachments={[chip({ key: "STRIPE_KEY" }), chip({ key: "ATTACHED_SECRET_ABCDEF", description: "OpenAI key" })]} />)
    expect(html).toContain("STRIPE_KEY")
    expect(html).toContain("OpenAI key")
    expect(html).not.toContain("ATTACHED_SECRET_ABCDEF")
    expect(html).not.toContain("<button")
    expect(html).not.toContain("0 B")
  })

  test("say when one was not saved", () => {
    expect(renderToStaticMarkup(<UserMessageAttachments attachments={[chip({ key: "STRIPE_KEY", lost: true })]} />)).toContain("Secret, not saved")
  })
})
