import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { MemoryRouter } from "react-router-dom"
import { TranscriptRenderOptionsProvider } from "./render-context"
import { TranscriptMarkdown } from "./shared"
import { createMarkdownComponents, markdownComponents, OpenLocalLinkProvider } from "./shared"
import { AssistantText } from "./TextMessage"
import type { ReplyFile } from "../../../shared/reply-files"

describe("markdownComponents", () => {
  test("exports recognize absolute chat links against the source origin, not the viewer", () => {
    const html = renderToStaticMarkup(
      <TranscriptRenderOptionsProvider value={{ localLinkMode: "text", sourceOrigin: "http://kanna.example:5174" }}>
        <TranscriptMarkdown text={[
          "[Source chat](http://kanna.example:5174/chat/abc-123)",
          "[External chat](https://other.example/chat/abc-123)",
          "[Docs](https://docs.example/guide)",
        ].join("\n\n")} />
      </TranscriptRenderOptionsProvider>
    )
    expect(html).toContain("Source chat</span>")
    expect(html).not.toContain('href="http://kanna.example:5174/chat/abc-123"')
    expect(html).toContain('href="https://other.example/chat/abc-123"')
    expect(html).toContain('href="https://docs.example/guide"')
  })

  test("renders chat references as same-page router links", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TranscriptMarkdown text="[Dual Stripe Account Support](/chat/abc-123)" />
      </MemoryRouter>
    )
    expect(html).toContain('href="/chat/abc-123"')
    expect(html).toContain('data-discover="true"')
    expect(html).not.toContain('target="_blank"')
  })

  test("keeps chat links inert in standalone exports", () => {
    const html = renderToStaticMarkup(
      <TranscriptRenderOptionsProvider value={{ localLinkMode: "text" }}>
        <TranscriptMarkdown text="[Other chat](/chat/abc-123)" />
      </TranscriptRenderOptionsProvider>
    )
    expect(html).toContain("Other chat")
    expect(html).not.toContain("href=")
  })

  test("renders markdown headings with transcript-specific sizes and no bold weight", () => {
    const html = renderToStaticMarkup(
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {"# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six"}
      </Markdown>
    )

    expect(html).toContain('<h1 class="text-[20px] font-normal')
    expect(html).toContain('<h2 class="text-[18px] font-normal')
    expect(html).toContain('<h3 class="text-[16px] font-normal')
    expect(html).toContain('<h4 class="text-[16px] font-normal')
    expect(html).toContain('<h5 class="text-[16px] font-normal')
    expect(html).toContain('<h6 class="text-[16px] font-normal')
  })

  test("renders markdown blockquotes with quote styling", () => {
    const html = renderToStaticMarkup(
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {"> quoted line"}
      </Markdown>
    )

    expect(html).toContain("<blockquote")
    expect(html).toContain("border-l-2")
    expect(html).toContain("<p")
    expect(html).toContain("quoted line")
  })

  test("preserves nested markdown inside blockquotes", () => {
    const html = renderToStaticMarkup(
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {"> [docs](https://example.com)\n> \n> - item"}
      </Markdown>
    )

    expect(html).toContain("<blockquote")
    expect(html).toContain("<a")
    expect(html).toContain("https://example.com")
    expect(html).toContain("<ul")
    expect(html).toContain("<li")
  })

  test("renders local file links without browser target handling", () => {
    const html = renderToStaticMarkup(
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={createMarkdownComponents({ onOpenLocalLink: () => {} })}
      >
        {"[app.ts](/Users/me/Projects/kanna/src/client/app/App.tsx#L1)"}
      </Markdown>
    )

    expect(html).toContain("/Users/me/Projects/kanna/src/client/app/App.tsx#L1")
    expect(html).not.toContain('target="_blank"')
  })

  test("renders local file links without browser target handling when provided by context", () => {
    const html = renderToStaticMarkup(
      <OpenLocalLinkProvider onOpenLocalLink={() => {}}>
        <Markdown
          remarkPlugins={[remarkGfm]}
          components={createMarkdownComponents()}
        >
          {"[app.ts](/Users/me/Projects/kanna/src/client/app/App.tsx#L1)"}
        </Markdown>
      </OpenLocalLinkProvider>
    )

    expect(html).toContain("/Users/me/Projects/kanna/src/client/app/App.tsx#L1")
    expect(html).not.toContain('target="_blank"')
  })
})

describe("a ticket link in an older chat", () => {
  test("is a link to its chat, with the address as written", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TranscriptMarkdown text="See [#8 One live row per hand-off](/chat/deleg-9?ticket=tk_00000d)." />
      </MemoryRouter>,
    )
    expect(html).toMatch(/<a[^>]*href="\/chat\/deleg-9\?ticket=tk_00000d"[^>]*>#8 One live row per hand-off<\/a>/)
  })
})


describe("local files in a reply", () => {
  const file = (path: string, kind: ReplyFile["kind"] = "image"): ReplyFile => ({
    type: "attachment", path, name: path.split("/").pop()!, kind, mimeType: "", size: 1, url: `/api/chats/c/media/copy-${path.split("/").pop()}`,
  })
  const render = (text: string, files?: ReplyFile[]) => renderToStaticMarkup(
    <OpenLocalLinkProvider onOpenLocalLink={() => {}}><AssistantText text={text} files={files} /></OpenLocalLinkProvider>
  )

  test("an image or link with a copy uses the copy, whatever form the path took", () => {
    const html = render("![Preview](./out/a%20b.png) [Clip](file:///tmp/clip.mp4) ![Movie](/tmp/movie.mp4) [Data](data.csv)", [
      file("./out/a b.png"), file("/tmp/clip.mp4", "video"), file("/tmp/movie.mp4", "video"), file("data.csv", "file"),
    ])
    expect(html).toContain('<img src="/api/chats/c/media/copy-a b.png" alt="Preview"')
    expect(html).toContain('<a href="/api/chats/c/media/copy-clip.mp4"')
    expect(html).toContain('<video src="/api/chats/c/media/copy-movie.mp4"')
    expect(html).toContain('<a href="/api/chats/c/media/copy-data.csv"')
  })

  test("one without a copy shows its name and path, not a broken image or a dead link", () => {
    const html = render("![Preview](./out/gone.png) [Archive](out.zip)")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("<a ")
    const text = html.replace(/<[^>]+>/g, "")
    for (const part of ["Preview ./out/gone.png", "Archive out.zip"]) expect(text).toContain(part)
  })

  test("a missing file's path wraps between its segments", () => {
    const segments = (path: string) => [...render(`![x](${path})`).matchAll(/<span class="inline-block[^"]*">([^<]*)</g)].map((match) => match[1])
    expect(segments("./.kanna/out/forecast-night.png")).toEqual(["./", ".kanna/", "out/", "forecast-night.png"])
    expect(segments("/tmp/a.png")).toEqual(["/tmp/", "a.png"])
    expect(segments("a.png")).toEqual(["a.png"])
  })

  test("web images, and links to source files, are what they were", () => {
    const html = render("![Web](https://example.com/x.png) [Source](/repo/src/app.ts#L10) [Relative](src/app.ts) [File](file:///repo/a.ts#L3)")
    expect(html).toContain('<img src="https://example.com/x.png" alt="Web"/>')
    expect(html).toContain('href="/repo/src/app.ts#L10"')
    expect(html).toContain('href="src/app.ts"')
    // It opens in the editor like any absolute path. It used to be blanked.
    expect(html).toContain('href="/repo/a.ts#L3"')
    // A sent file's own address is a page to open, not a path on the machine.
    expect(render("[Sent](/api/chats/c/media/x.png)")).toContain('href="/api/chats/c/media/x.png" target="_blank"')
  })
})
