import { describe, expect, test } from "bun:test"
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu"
import type { ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatRowMenuItems } from "./Menus"

/**
 * The items as an open menu shows them. Forced open and without the portal,
 * which renders nothing on the server.
 */
function renderItems(props: Partial<ComponentProps<typeof ChatRowMenuItems>> = {}) {
  const noop = () => undefined
  return renderToStaticMarkup(
    <ContextMenuPrimitive.Root>
      <ContextMenuPrimitive.Content forceMount>
        <ChatRowMenuItems
          canFork
          editorLabel="VS Code"
          onNewChat={noop}
          onRename={noop}
          onShare={noop}
          onCopyPath={noop}
          onOpenInFinder={noop}
          onOpenInEditor={noop}
          onFork={noop}
          onArchive={noop}
          onDelete={noop}
          {...props}
        />
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Root>,
  )
}

describe("ChatRowMenuItems", () => {
  test("offers Copy Link, after Share", () => {
    const html = renderItems({ onCopyLink: async () => true })

    expect(html).toContain("Copy Link")
    expect(html.indexOf("Copy Link")).toBeGreaterThan(html.indexOf("Share"))
    expect(html.indexOf("Copy Link")).toBeLessThan(html.indexOf("Fork"))
  })

  test("leaves Copy Link out where a link has nowhere to lead", () => {
    expect(renderItems()).not.toContain("Copy Link")
  })
})
