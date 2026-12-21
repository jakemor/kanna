import { useEffect, useState } from "react"
import { Loader2, X } from "lucide-react"
import { formatWorkedDuration } from "../../../shared/turn-fold-label"
import type { WaitingOn } from "../../../shared/types"
import { cn } from "../../lib/utils"
import { waitingOnLabel } from "../../lib/waiting-on"
import { MetaRow, MetaContent } from "./shared"
import { AnimatedShinyText } from "../ui/animated-shiny-text"

const STATUS_LABELS: Record<string, string> = {
  connecting: "Connecting...",
  acquiring_sandbox: "Booting...",
  initializing: "Initializing...",
  starting: "Starting...",
  running: "Running...",
  waiting_for_user: "Waiting...",
  failed: "Failed",
}

interface ProcessingMessageProps {
  status?: string
  /** With `waiting_on_subagent`: how many of what, for the line to say. */
  waitingOn?: WaitingOn
  /**
   * Opens the list of the chats under this one, which makes a line that
   * counts chats a button. Left out where there is no list to open.
   */
  onOpenChats?: () => void
  /** While running: when the turn started, for the line to count up from. */
  workingSince?: number | null
}

/** "Working for 1m 3s...", ticking once a second; "Working..." for the first second. */
function useWorkingLabel(since: number | null | undefined): string | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since == null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [since])
  if (since == null) return null
  const elapsed = now - since
  return elapsed < 1000 ? "Working..." : `Working for ${formatWorkedDuration(elapsed)}...`
}

export function ProcessingMessage({ status, waitingOn, onOpenChats, workingSince }: ProcessingMessageProps) {
  const workingLabel = useWorkingLabel(status === "running" ? workingSince : null)
  // Waiting on a subagent is a line of words and no more. Nothing is
  // happening in this chat for a spinner to stand for, and the shimmer on the
  // words already says the wait is live. With no mark before it the line
  // starts where the messages above it do.
  if (status === "waiting_on_subagent") {
    const words = waitingOnLabel(waitingOn)
    // Only a line that counts chats opens anything. The provider's own
    // agents are not chats, and no list holds them.
    const opens = onOpenChats !== undefined && waitingOn !== undefined && waitingOn.chats > 0
    const line = (
      <AnimatedShinyText
        className={cn("!mx-0 text-sm", opens && "transition-colors group-hover/waiting:text-foreground group-focus-visible/waiting:text-foreground")}
        shimmerWidth={44}
      >
        {words}
      </AnimatedShinyText>
    )
    return (
      <MetaRow className="mt-3">
        <MetaContent>
          {opens ? (
            <button
              type="button"
              onClick={onOpenChats}
              aria-label={`${words}. Show delegated chats`}
              // On a phone the `before` box makes the line a finger's height
              // to tap (its 20px and 12 either side) without moving it.
              className="group/waiting relative flex cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:before:absolute max-md:before:-inset-x-2 max-md:before:-inset-y-3 max-md:before:content-['']"
            >
              {line}
            </button>
          ) : line}
        </MetaContent>
      </MetaRow>
    )
  }

  const label = workingLabel ?? ((status ? STATUS_LABELS[status] : undefined) || "Processing...")
  const isFailed = status === "failed"

  return (
    <MetaRow className="ml-[1px] mt-3">
      <MetaContent>
        {isFailed ? (
          <X className="size-4.5 text-red-500" />
        ) : (
          <Loader2 className="size-4.5 animate-spin text-muted-icon" />
        )}
        <AnimatedShinyText className="ml-[1px] text-sm" shimmerWidth={44}>
          {label}
        </AnimatedShinyText>
      </MetaContent>
    </MetaRow>
  )
}
