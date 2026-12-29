import { describe, expect, test } from "bun:test"
import type { SidebarChatRow } from "../../../shared/types"
import { flattenSidebarThreads } from "../../lib/thread-sections"
import { getProjectChatGroups } from "./ProjectChatSections"

const NOW = new Date(2026, 9, 1, 12).getTime()
const DAY = 24 * 60 * 60 * 1_000

const row = (chatId: string, at: number, extra: Partial<SidebarChatRow> = {}): SidebarChatRow => ({
  _id: chatId, _creationTime: at, chatId, title: chatId, status: "idle", unread: false,
  localPath: "/tmp/p", provider: "claude", hasAutomation: false, lastMessageAt: at, ...extra,
})

const threads = flattenSidebarThreads({
  projectGroups: [{
    groupKey: "p", title: "p", realTitle: "p", localPath: "/tmp/p",
    chats: [
      row("today", NOW - 1_000),
      row("unread", NOW - DAY, { unread: true }),
      row("uncommitted", NOW, { uncommittedWork: true }),
      row("uncommitted-old", NOW - DAY, { uncommittedWork: true }),
    ],
    previewChats: [], olderChats: [], defaultCollapsed: false,
  }],
})
const groups = (showRelevant?: boolean) => getProjectChatGroups(threads, NOW, { showRelevant })
  .map((group) => [group.label, group.threads.map((thread) => thread.chatId)])

describe("getProjectChatGroups", () => {
  test("has a Relevant heading unless it is off, when its chats are under their dates", () => {
    expect(groups()).toEqual([
      ["Review", ["unread"]],
      ["Relevant", ["uncommitted", "uncommitted-old"]],
      ["Today", ["today"]],
    ])
    expect(groups(false)).toEqual([
      ["Review", ["unread"]],
      ["Today", ["uncommitted", "today"]],
      ["Yesterday", ["uncommitted-old"]],
    ])
  })
})
