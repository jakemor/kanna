import { memo, type RefObject } from "react"
import { ChatInput, type ChatInputHandle } from "../../components/chat-ui/ChatInput"
import type { ContextWindowSnapshot } from "../../lib/contextWindow"
import type { SecretSocket } from "../../lib/attach-secret"
import type { KannaState } from "../useKannaState"
import type { AgentProvider, ChatSkillsSnapshot } from "../../../shared/types"

interface ChatInputDockProps {
  inputRef: RefObject<HTMLDivElement | null>
  onLayoutChange: () => void
  chatInputRef: RefObject<ChatInputHandle | null>
  chatInputElementRef: RefObject<HTMLTextAreaElement | null>
  activeChatId: string | null
  previousPrompt: string | null
  hasSelectedProject: boolean
  runtimeStatus: string | null
  canCancel: boolean
  /** Running sub-chats a stop could take with it. See `countCascadingSubchats`. */
  cascadingSubchats?: number
  projectId: string | null
  projectPath: string | null
  projectRepoLabel: string | null
  activeProvider: AgentProvider | null
  availableProviders: KannaState["availableProviders"]
  contextWindowSnapshot: ContextWindowSnapshot | null
  onSubmit: KannaState["handleSend"]
  onCancel: (options?: { cascade?: boolean }) => void
  onEditModels: () => void
  onListSkills?: (provider: AgentProvider) => Promise<ChatSkillsSnapshot>
  /** See `ChatInput`: what "Add secret" sends through. */
  socket?: SecretSocket
  /** See `ChatInput`: the previewed chat's composer passes both. */
  placeholder?: string
  secondary?: boolean
  /** See `ChatInput`: ⌘/Ctrl+Enter on an empty composer sends this one now. */
  oldestQueuedMessageId: string | null
  onSendQueuedNow: (queuedMessageId: string) => Promise<void>
  /**
   * For a chat that runs on another machine (`runtime.remote`): its name, and
   * where it opens there. Plain values, not the object, which is new with
   * every push and would undo the memo.
   */
  remoteMachine?: string
  remoteAppUrl?: string
  /** A chat this machine did not start there: no composer, since nothing here can send to it. */
  remoteReadOnly?: boolean
}

export const ChatInputDock = memo(function ChatInputDock({
  inputRef,
  onLayoutChange,
  chatInputRef,
  chatInputElementRef,
  activeChatId,
  previousPrompt,
  hasSelectedProject,
  runtimeStatus,
  canCancel,
  cascadingSubchats,
  projectId,
  projectPath,
  projectRepoLabel,
  activeProvider,
  availableProviders,
  contextWindowSnapshot,
  onSubmit,
  onCancel,
  onEditModels,
  onListSkills,
  socket,
  placeholder,
  secondary,
  oldestQueuedMessageId,
  onSendQueuedNow,
  remoteMachine,
  remoteAppUrl,
  remoteReadOnly,
}: ChatInputDockProps) {
  return (
    <div className="absolute bottom-0 left-0 right-0 z-20 pointer-events-none">
      <div className="relative pointer-events-auto" ref={inputRef}>
        {/* The wash is its own layer, ending at the transcript's scrollbar
            gutter so it stops dimming the scrollbar (which paints below any
            later positioned sibling and can't be raised with z-index). It has
            to be a layer rather than a background on this wrapper: the wrapper
            stays full width so the composer inside it remains centred on the
            card, not on the card minus the gutter. In `surface`, not the
            page's background: the dock also sits in the viewer's card, which
            is another colour in dark mode. */}
        <div className="absolute inset-y-0 left-0 right-[var(--transcript-scrollbar-w,0px)] bg-gradient-to-t from-surface via-surface to-surface/10 md:to-surface/0 pointer-events-none" />
        <div className="relative">
          {remoteMachine ? <RemoteChatNote machine={remoteMachine} appUrl={remoteAppUrl} readOnly={Boolean(remoteReadOnly)} /> : null}
          {remoteReadOnly ? null : <ChatInput
            ref={chatInputRef}
            inputElementRef={chatInputElementRef}
            onLayoutChange={onLayoutChange}
            key={activeChatId ?? "new-chat"}
            onSubmit={onSubmit}
            onCancel={onCancel}
            disabled={!hasSelectedProject}
            canCancel={canCancel}
            cascadingSubchats={cascadingSubchats}
            chatId={activeChatId}
            projectId={projectId}
            projectPath={projectPath}
            projectRepoLabel={projectRepoLabel}
            activeProvider={activeProvider}
            availableProviders={availableProviders}
            contextWindowSnapshot={contextWindowSnapshot}
            previousPrompt={previousPrompt}
            onEditModels={onEditModels}
            onListSkills={onListSkills}
            socket={socket}
            placeholder={placeholder}
            secondary={secondary}
            oldestQueuedMessageId={oldestQueuedMessageId}
            onSendQueuedNow={onSendQueuedNow}
          />}
        </div>
      </div>
    </div>
  )
})

/** Where a remote chat runs, over its composer, or in its place when it opens here to read only. */
function RemoteChatNote({ machine, appUrl, readOnly }: { machine: string; appUrl?: string; readOnly: boolean }) {
  return (
    <p className={`mx-auto flex max-w-[840px] flex-wrap items-center justify-center gap-x-2 px-4 text-center text-xs text-muted-foreground ${readOnly ? "pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]" : "pt-2"}`}>
      <span>{readOnly ? `Runs on ${machine}, and opens here to read only.` : `Runs on ${machine}.`}</span>
      {appUrl ? (
        <a href={appUrl} target="_blank" rel="noopener noreferrer" className="underline decoration-muted-foreground/40 hover:text-foreground">
          Open on {machine}
        </a>
      ) : null}
    </p>
  )
}
