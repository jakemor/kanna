import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ScrollArea } from "../ui/scroll-area"

/** Names a chip to the strip, which brings a new one into view. */
export const ATTACHMENT_ID_ATTRIBUTE = "data-attachment-id"

const FADE = "48px"

/**
 * The composer's row of attachments, which scrolls sideways once they don't
 * fit. An edge with more past it fades: the cards are one width, so a row of
 * them can end exactly at the edge and look complete.
 */
export function AttachmentStrip({ ids, children }: { ids: string[]; children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ before: false, after: false })

  const measure = useCallback(() => {
    const element = scrollRef.current
    if (!element) return
    const before = element.scrollLeft > 1
    const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    setMore((current) => current.before === before && current.after === after ? current : { before, after })
  }, [])

  useLayoutEffect(() => {
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    if (scrollRef.current) observer.observe(scrollRef.current)
    // An image's card gets its width when the image loads.
    if (rowRef.current) observer.observe(rowRef.current)
    return () => observer.disconnect()
  }, [measure])

  // One just added past the edge would otherwise seem not to have been.
  const shownIds = useRef(ids)
  useEffect(() => {
    const added = ids.filter((id) => !shownIds.current.includes(id)).at(-1)
    shownIds.current = ids
    const element = scrollRef.current
    const card = added && element?.querySelector<HTMLElement>(`[${ATTACHMENT_ID_ATTRIBUTE}="${CSS.escape(added)}"]`)
    if (!element || !card) return
    const past = card.offsetLeft + card.offsetWidth - (element.scrollLeft + element.clientWidth)
    if (past > 0) element.scrollLeft += past + parseInt(FADE)
    else if (card.offsetLeft < element.scrollLeft) element.scrollLeft = card.offsetLeft - parseInt(FADE)
  }, [ids])

  return (
    <ScrollArea
      ref={scrollRef}
      onScroll={measure}
      // A plain mouse wheel only turns up and down.
      onWheel={(event) => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}
      // `ScrollArea` lets a finger pan up and down only, which here is not at all.
      className="touch-auto overflow-x-auto overflow-y-hidden whitespace-nowrap px-2 pb-2"
      style={more.before || more.after ? {
        maskImage: `linear-gradient(to right, ${more.before ? "transparent" : "black"}, black ${FADE}, black calc(100% - ${FADE}), ${more.after ? "transparent" : "black"})`,
      } : undefined}
    >
      <div ref={rowRef} className="flex w-max items-end gap-2 pt-2">
        {children}
      </div>
    </ScrollArea>
  )
}
