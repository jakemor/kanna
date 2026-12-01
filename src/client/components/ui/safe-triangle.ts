/**
 * The geometry and the intent rules behind a hover card's safe triangle (see
 * `ListHoverCard`), apart from the DOM so they can be tested.
 *
 * The technique is the one Radix's submenus ("pointer grace area") and
 * Floating UI's `safePolygon` both use: a triangle from where the pointer
 * left its row to the card's near edge, fixed once the pointer is off the
 * row. Inside it, other rows don't take the card. Being inside is not enough
 * on its own, though, or the card stays up under a pointer that has plainly
 * gone somewhere else: a slow drift down the list can stay inside a tall
 * card's triangle for hundreds of pixels. So the pointer has to keep moving
 * like it is aiming, and the hold ends the moment it stops:
 *
 *   - It stops: no move for `SAFE_TRIANGLE_STOP_MS` (Floating UI's 40ms).
 *   - It slows: a move under `SAFE_TRIANGLE_MIN_SPEED_PX_PER_MS` (Floating
 *     UI's 0.1px/ms). Aiming is a quick, ballistic move; a drift is not.
 *   - It turns back: a move away from the card's side (Radix's direction
 *     check, which it runs on the horizontal axis for its side submenus).
 */

export interface Point {
  x: number
  y: number
}

/** A pointer position and when it was there, in `event.timeStamp`'s milliseconds. */
export interface PointerSample extends Point {
  time: number
}

/** Which side of its row the card sits on, as Radix placed it (`data-side`). */
export type CardSide = "left" | "right" | "top" | "bottom"

export type Triangle = [Point, Point, Point]

/** How far behind the pointer the triangle's point sits, so the pointer is inside it and not on its tip. */
export const SAFE_TRIANGLE_APEX_BACKSET_PX = 6
/** How long the pointer may rest inside the triangle before it is taken to have stopped aiming. */
export const SAFE_TRIANGLE_STOP_MS = 40
/** The slowest a move inside the triangle may be and still count as aiming. */
export const SAFE_TRIANGLE_MIN_SPEED_PX_PER_MS = 0.1

/** Radix's `data-side`, with anything it doesn't name read as the default, right. */
export function toCardSide(side: string | undefined): CardSide {
  return side === "left" || side === "top" || side === "bottom" ? side : "right"
}

/** The triangle from `apex` (the pointer's last point on the row) to the card's near edge. */
export function safeTriangle(
  apex: Point,
  card: { left: number; right: number; top: number; bottom: number },
  side: CardSide,
): Triangle {
  if (side === "bottom" || side === "top") {
    // Above or below its row: the card's near edge runs side to side.
    const opensDown = side === "bottom"
    const nearY = opensDown ? card.top : card.bottom
    const apexY = apex.y + (opensDown ? -SAFE_TRIANGLE_APEX_BACKSET_PX : SAFE_TRIANGLE_APEX_BACKSET_PX)
    return [{ x: apex.x, y: apexY }, { x: card.left, y: nearY }, { x: card.right, y: nearY }]
  }
  const opensRight = side === "right"
  const nearX = opensRight ? card.left : card.right
  const apexX = apex.x + (opensRight ? -SAFE_TRIANGLE_APEX_BACKSET_PX : SAFE_TRIANGLE_APEX_BACKSET_PX)
  return [{ x: apexX, y: apex.y }, { x: nearX, y: card.top }, { x: nearX, y: card.bottom }]
}

export function isInsideTriangle(point: Point, [a, b, c]: Triangle) {
  const side = (p: Point, q: Point, r: Point) => (p.x - r.x) * (q.y - r.y) - (q.x - r.x) * (p.y - r.y)
  const first = side(point, a, b)
  const second = side(point, b, c)
  const third = side(point, c, a)
  const hasNegative = first < 0 || second < 0 || third < 0
  const hasPositive = first > 0 || second > 0 || third > 0
  return !(hasNegative && hasPositive)
}

/**
 * Whether the move from `previous` to `current` still reads as aiming at a
 * card on `side`: not away from it, and not slower than a drift.
 *
 * A move that carries no information (the first one, or one that went
 * nowhere, which browsers do send) passes; a pointer that has really stopped
 * is caught by the stop timer instead.
 */
export function isAimingMove(previous: PointerSample | null, current: PointerSample, side: CardSide) {
  if (!previous) return true
  const dx = current.x - previous.x
  const dy = current.y - previous.y
  const elapsed = current.time - previous.time
  const distance = Math.hypot(dx, dy)
  if (distance === 0 || elapsed <= 0) return true
  const towardCard = side === "right" ? dx : side === "left" ? -dx : side === "bottom" ? dy : -dy
  if (towardCard < 0) return false
  return distance / elapsed >= SAFE_TRIANGLE_MIN_SPEED_PX_PER_MS
}
