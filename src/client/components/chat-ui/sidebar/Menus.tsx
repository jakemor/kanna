import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { Archive, Check, Code, Copy, EyeOff, FolderOpen, Github, Link2, Pencil, PencilOff, Pin, PinOff, RotateCcw, Split, SquarePen, Trash2, UserRoundPlus } from "lucide-react"
import { DelegatorIcon } from "../delegator-icon"
import { getRepoUrlLabel } from "../../../../shared/git-url"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  useCloseContextMenu,
} from "../../ui/context-menu"
import { useOpenedOnce } from "../../../hooks/useOpenedOnce"

/**
 * "Open on GitHub" (or GitLab, or whatever host the remote names), sitting with
 * the other Open-in items.
 *
 * Renders nothing without a URL — a project with no `origin`, or one whose
 * remote is a bare path, has no page to open, and a permanently disabled row in
 * every menu would cost more than it explains.
 *
 * Opens in *this* browser rather than through `system.openExternal`: that
 * command opens things on the machine the project lives on, which is the wrong
 * screen the moment that machine isn't the one you're sitting at.
 */
export function OpenRepoMenuItem({ repoUrl }: { repoUrl?: string }) {
  if (!repoUrl) return null

  return (
    <ContextMenuItem
      onSelect={(event) => {
        event.preventDefault()
        window.open(repoUrl, "_blank", "noopener,noreferrer")
      }}
    >
      <Github className="h-3.5 w-3.5" />
      <span className="text-xs font-medium">Open on {getRepoUrlLabel(repoUrl)}</span>
    </ContextMenuItem>
  )
}

export function ProjectSectionMenu({
  editorLabel,
  repoUrl,
  onNewChat,
  newChatDisabled = false,
  onRename,
  onCopyPath,
  onShowArchived,
  onOpenInFinder,
  onOpenInEditor,
  onHide,
  pinned,
  onTogglePin,
  children,
}: {
  /** With `onTogglePin`, adds Pin / Unpin: the Channels view pins projects. */
  pinned?: boolean
  onTogglePin?: () => void
  editorLabel: string
  /** The project's forge page; absent when it has no browsable origin. */
  repoUrl?: string
  onNewChat: () => void
  newChatDisabled?: boolean
  onRename: () => void
  onCopyPath: () => void
  onShowArchived: () => void
  onOpenInFinder: () => void
  onOpenInEditor: () => void
  onHide: () => void
  children: ReactNode
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className="[&_svg]:size-3.5">
        <ContextMenuItem onSelect={onNewChat} disabled={newChatDisabled}>
          <SquarePen />
          <span>New Chat</span>
        </ContextMenuItem>
        {onTogglePin ? (
          <ContextMenuItem onSelect={onTogglePin}>
            {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
            <span className="text-xs font-medium">{pinned ? "Unpin" : "Pin"}</span>
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem
          onSelect={onRename}
        >
          <Pencil className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Rename</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={(event) => {
            event.stopPropagation()
            onCopyPath()
          }}
        >
          <Copy className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Copy Path</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={(event) => {
            event.stopPropagation()
            onShowArchived()
          }}
        >
          <Archive className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Show Archived</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={(event) => {
            event.stopPropagation()
            onOpenInFinder()
          }}
        >
          <FolderOpen className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Show in Finder</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={(event) => {
            event.stopPropagation()
            onOpenInEditor()
          }}
        >
          <Code className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Open in {editorLabel}</span>
        </ContextMenuItem>
        <OpenRepoMenuItem repoUrl={repoUrl} />
        <ContextMenuItem
          onSelect={(event) => {
            event.stopPropagation()
            onHide()
          }}
        >
          <EyeOff className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Hide</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/**
 * A chat's right-click menu, around whatever stands for the chat. Its items
 * are `ChatRowMenuItems`.
 */
export function ChatRowMenu({
  children,
  ...items
}: ComponentProps<typeof ChatRowMenuItems> & { children: ReactNode }) {
  // There is one of these per sidebar row and the menu below is a dozen items
  // with icons, rebuilt on every render of the row that owns it. Nothing is
  // built until the menu has actually been opened once — see `useOpenedOnce`.
  const [menuOpened, handleMenuOpenChange] = useOpenedOnce()

  return (
    <ContextMenu onOpenChange={handleMenuOpenChange}>
      <ContextMenuTrigger asChild>
        {children}
      </ContextMenuTrigger>
      {!menuOpened ? null : (
        <ContextMenuContent>
          <ChatRowMenuItems {...items} />
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

/** How long "Copied" shows in the menu before it closes. */
const COPY_LINK_FEEDBACK_MS = 700

/**
 * "Copy Link": the chat's URL to the clipboard. The menu stays open a moment
 * on "Copied" (or "Couldn't Copy"), the way Share Chat in the navbar's menu
 * shows its check, and then closes; a menu that closed at once would leave no
 * sign the copy happened.
 *
 * The copy starts inside the select handler, while the click still counts as
 * a user gesture, which `navigator.clipboard` needs in Safari and iOS.
 */
function CopyLinkMenuItem({ onCopyLink }: { onCopyLink: () => Promise<boolean> }) {
  const closeMenu = useCloseContextMenu()
  const [result, setResult] = useState<"copied" | "failed" | null>(null)
  const closeTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])

  return (
    <ContextMenuItem
      closeOnSelect={false}
      onSelect={(event) => {
        event.preventDefault()
        if (result !== null) return
        void onCopyLink().catch(() => false).then((copied) => {
          setResult(copied ? "copied" : "failed")
          closeTimer.current = window.setTimeout(() => closeMenu?.(), COPY_LINK_FEEDBACK_MS)
        })
      }}
    >
      {result === "copied"
        ? <Check className="h-3.5 w-3.5 text-emerald-400" />
        : <Link2 className="h-3.5 w-3.5" />}
      <span className="text-xs font-medium">
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn't Copy" : "Copy Link"}
      </span>
    </ContextMenuItem>
  )
}

/**
 * The items of a chat's right-click menu (`ChatRowMenu`). Apart from the menu
 * so a test can render them without opening it.
 */
export function ChatRowMenuItems({
  canFork,
  archived,
  pinned,
  onTogglePin,
  editorLabel,
  repoUrl,
  onNewChat,
  onRename,
  onShare,
  onCopyLink,
  onCopyPath,
  onOpenInFinder,
  onOpenInEditor,
  onFork,
  onArchive,
  onRestore,
  onClearDraft,
  onDelete,
  delegatorToggleTitle,
  onToggleDelegator,
  leadingItems,
}: {
  pinned?: boolean
  onTogglePin?: () => void
  /** What the role switch says (`delegatorToggleTitle`). */
  delegatorToggleTitle?: string
  /**
   * Makes the chat a delegator, or one that works directly. Absent where that
   * cannot be done: an archived chat, and a harness with no chat tools to
   * delegate with.
   */
  onToggleDelegator?: () => void
  canFork?: boolean
  /** Archived chats swap the Archive item for a leading Restore item. */
  archived?: boolean
  editorLabel: string
  /** The project's forge page; absent when it has no browsable origin. */
  repoUrl?: string
  /** Starts a fresh chat in this chat's project. */
  onNewChat: () => void
  onRename: () => void
  onShare: () => void
  /**
   * Copies the chat's link, resolving whether it reached the clipboard.
   * Absent where a link has nowhere to lead (the standalone export).
   */
  onCopyLink?: () => Promise<boolean>
  onCopyPath: () => void
  onOpenInFinder: () => void
  onOpenInEditor: () => void
  onFork: () => void
  onArchive: () => void
  onRestore?: () => void
  /**
   * Throws away the chat's unsent draft. Absent when there is no draft, which
   * is most rows — a section that only ever appears when there's something to
   * clear beats a permanently greyed-out item in every menu.
   */
  onClearDraft?: () => void
  onDelete: () => void
  /**
   * Items for where the chat is being shown, ahead of the chat's own and set
   * off from them: a tab's Close items. They act on the place, not the chat.
   */
  leadingItems?: ReactNode
}) {
  return (
    <>
      {leadingItems ? (
        <>
          {leadingItems}
          <ContextMenuSeparator />
        </>
      ) : null}
      {onTogglePin ? (
        <ContextMenuItem onSelect={onTogglePin}>
          {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
          <span className="text-xs font-medium">{pinned ? "Unpin" : "Pin"}</span>
        </ContextMenuItem>
      ) : null}
      {onToggleDelegator ? (
        // The role is in the agent's system prompt, so the flip waits for
        // the chat's next turn, which restarts the agent's session with
        // the conversation carried over. The item says so where it is read.
        <ContextMenuItem onSelect={onToggleDelegator} title="Takes effect on this chat's next turn, which restarts its agent session">
          <DelegatorIcon className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">{delegatorToggleTitle}</span>
          <span className="ml-auto pl-3 text-[11px] text-muted-foreground">Next turn</span>
        </ContextMenuItem>
      ) : null}
      {/* Draft leads: its own section, for something only this chat has and
          only while it has it — so when it's there, it's what you opened the
          menu for. */}
      {onClearDraft ? (
        <>
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault()
              onClearDraft()
            }}
          >
            <PencilOff className="h-3.5 w-3.5" />
            <span className="text-xs font-medium">Clear Draft</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}

      {archived && onRestore ? (
        <>
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault()
              onRestore()
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="text-xs font-medium">Restore</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}

      {/* Chat actions */}
      <ContextMenuItem
        onSelect={(event) => {
          event.preventDefault()
          onRename()
        }}
      >
        <Pencil className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Rename</span>
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={(event) => {
          event.preventDefault()
          onShare()
        }}
      >
        <UserRoundPlus className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Share</span>
      </ContextMenuItem>
      {onCopyLink ? <CopyLinkMenuItem onCopyLink={onCopyLink} /> : null}
      <ContextMenuItem
        disabled={!canFork}
        onSelect={(event) => {
          event.preventDefault()
          if (!canFork) return
          onFork()
        }}
      >
        <Split className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Fork</span>
      </ContextMenuItem>

      <ContextMenuSeparator />

      {/* Project actions */}
      <ContextMenuItem
        onSelect={(event) => {
          event.preventDefault()
          onNewChat()
        }}
      >
        <SquarePen className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">New Chat</span>
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={(event) => {
          event.stopPropagation()
          onCopyPath()
        }}
      >
        <Copy className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Copy Path</span>
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={(event) => {
          event.preventDefault()
          onOpenInFinder()
        }}
      >
        <FolderOpen className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Open in Finder</span>
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={(event) => {
          event.stopPropagation()
          onOpenInEditor()
        }}
      >
        <Code className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Open in {editorLabel}</span>
      </ContextMenuItem>
      <OpenRepoMenuItem repoUrl={repoUrl} />

      <ContextMenuSeparator />

      {/* Chat lifecycle */}
      {!archived ? (
        <ContextMenuItem
          onSelect={(event) => {
            event.preventDefault()
            onArchive()
          }}
        >
          <Archive className="h-3.5 w-3.5" />
          <span className="text-xs font-medium">Archive Chat</span>
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem
        onSelect={(event) => {
          event.preventDefault()
          onDelete()
        }}
        className="text-destructive dark:text-red-400 hover:bg-destructive/10 focus:bg-destructive/10 dark:hover:bg-red-500/20 dark:focus:bg-red-500/20"
      >
        <Trash2 className="h-3.5 w-3.5" />
        <span className="text-xs font-medium">Delete Chat</span>
      </ContextMenuItem>
    </>
  )
}
