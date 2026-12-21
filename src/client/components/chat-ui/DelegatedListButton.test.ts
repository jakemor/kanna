import { beforeEach, describe, expect, test } from "bun:test"
import { DEFAULT_RIGHT_SIDEBAR_SIZE, useRightSidebarStore } from "../../stores/rightSidebarStore"
import { getChatViewer, openViewer, useViewerStore } from "../../stores/viewerStore"
import { openDelegatedPane, toggleDelegatedPane } from "./DelegatedListButton"

const LIST = { kind: "delegated", chatId: "chat-1" } as const
const FILE = { kind: "file", projectId: "p1", path: "README.md" } as const

describe("openDelegatedPane", () => {
  beforeEach(() => {
    useRightSidebarStore.setState({ size: DEFAULT_RIGHT_SIDEBAR_SIZE, projects: {}, projectUi: {}, chatViewers: {}, viewerWidthPx: null })
    useViewerStore.setState({ chatKey: "", openCount: 0, chatJump: null, liveChatId: null, floor: null })
    useViewerStore.getState().setChat("chat-1")
  })

  test("opens the list, and leaves it open when asked again", () => {
    openDelegatedPane("chat-1")
    expect(getChatViewer()?.item).toEqual(LIST)
    const before = getChatViewer()
    openDelegatedPane("chat-1")
    expect(getChatViewer()).toBe(before)
    // Where the navbar's button shuts it.
    toggleDelegatedPane("chat-1")
    expect(getChatViewer()).toBeNull()
  })

  test("shows the list in place of something else in the pane", () => {
    openViewer(FILE)
    openDelegatedPane("chat-1")
    expect(getChatViewer()?.item).toEqual(LIST)
  })

  test("from a chat in the pane, that chat's own list goes back to it", () => {
    const previewed = { kind: "chat", chatId: "sub-1", delegated: "chat-1" } as const
    useViewerStore.getState().setFloor(LIST)
    openViewer(previewed)
    openDelegatedPane("sub-1")
    expect(getChatViewer()?.item).toEqual({ kind: "delegated", chatId: "sub-1" })
    useViewerStore.getState().close()
    expect(getChatViewer()?.item).toEqual(previewed)
    useViewerStore.getState().close()
    expect(getChatViewer()?.item).toEqual(LIST)
  })
})
