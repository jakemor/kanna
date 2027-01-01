import { forwardRef } from "react"
import type { LucideIcon } from "lucide-react"

/**
 * The delegator's mark: two chats, for a chat and the ones it started. A
 * chat is one round bubble everywhere else (Lucide's `MessageCircle`), so
 * two of them need no learning. Defined here and nowhere else, so every
 * place it is drawn (the menu item that switches a chat's role, the command
 * palette) changes together. The navbar's button wears it too
 * (`DelegatedListButton`). The iOS app draws the same symbol.
 *
 * Not on a chat's row or tab: with Delegator mode most chats are delegators,
 * so it would mark nearly every one and push out the harness or project
 * icon. Nor on the pane the navbar's button opens, or the title beside that
 * button: on a delegator's page the mark was once drawn four times.
 *
 * Nucleo UI Essential "msgs", licensed to Jake. It sits among Lucide's icons
 * and takes their props, with two differences to know about:
 * - It ignores `strokeWidth`. Its 1.5 on an 18 grid is already the weight of
 *   Lucide's 2 on 24, so a caller's 2 would draw it a third too heavy.
 * - It keeps Lucide's 24px default size. The navbar sets only a height, and
 *   the width left over is what its buttons are spaced by.
 *
 * Not the Workflow tool's icon, which is Lucide's `Workflow` and stays so.
 */
export const DelegatorIcon: LucideIcon = forwardRef(function DelegatorIcon(
  { size = 24, color = "currentColor", strokeWidth: _strokeWidth, absoluteStrokeWidth: _absoluteStrokeWidth, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      data-part="delegator"
      aria-hidden
      viewBox="0 0 18 18"
      width={size}
      height={size}
      fill="none"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
      strokeWidth={1.5}
    >
      <path d="M12.3181 4.75089C11.2329 3.24959 9.47131 2.26971 7.47751 2.26971C4.17641 2.26971 1.50012 4.94601 1.50012 8.24811C1.50012 9.33511 1.79482 10.3522 2.30292 11.2306C2.65692 11.8956 2.25982 13.4668 1.50012 14.2255C2.53062 14.281 3.88931 13.816 4.49501 13.4227C4.81311 13.6063 5.27912 13.8376 5.87282 14.0045" />
      <path d="M12.4999 7.7467C14.7085 7.7467 16.4995 9.53761 16.4995 11.7463C16.4995 12.4742 16.3022 13.1541 15.9627 13.7425C15.7254 14.1869 15.992 15.2383 16.4995 15.7467C15.8098 15.784 14.9015 15.472 14.4953 15.2099C14.226 15.3654 13.7976 15.5716 13.2377 15.6783C12.9986 15.7236 12.7515 15.7476 12.4991 15.7476C10.2896 15.7476 8.49951 13.9567 8.49951 11.748C8.49951 9.53929 10.2904 7.74841 12.4991 7.74841L12.4999 7.7467Z" />
    </svg>
  )
})
