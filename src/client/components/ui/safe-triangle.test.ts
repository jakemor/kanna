import { describe, expect, test } from "bun:test"
import {
  isAimingMove,
  isInsideTriangle,
  SAFE_TRIANGLE_APEX_BACKSET_PX,
  SAFE_TRIANGLE_MIN_SPEED_PX_PER_MS,
  safeTriangle,
  toCardSide,
} from "./safe-triangle"

// A card beside a sidebar: the row ends at x 280, the card runs from 290 to
// 610 and from 100 to 500. The pointer left its row at (200, 120).
const card = { left: 290, right: 610, top: 100, bottom: 500 }
const apex = { x: 200, y: 120 }

describe("safeTriangle", () => {
  test("beside the row, runs from just behind the pointer to the card's near edge", () => {
    expect(safeTriangle(apex, card, "right")).toEqual([
      { x: 200 - SAFE_TRIANGLE_APEX_BACKSET_PX, y: 120 },
      { x: 290, y: 100 },
      { x: 290, y: 500 },
    ])
    expect(safeTriangle({ x: 700, y: 120 }, card, "left")).toEqual([
      { x: 700 + SAFE_TRIANGLE_APEX_BACKSET_PX, y: 120 },
      { x: 610, y: 100 },
      { x: 610, y: 500 },
    ])
  })

  test("above or below the row, runs to the card's near edge side to side", () => {
    expect(safeTriangle({ x: 400, y: 80 }, card, "bottom")).toEqual([
      { x: 400, y: 80 - SAFE_TRIANGLE_APEX_BACKSET_PX },
      { x: 290, y: 100 },
      { x: 610, y: 100 },
    ])
    expect(safeTriangle({ x: 400, y: 520 }, card, "top")).toEqual([
      { x: 400, y: 520 + SAFE_TRIANGLE_APEX_BACKSET_PX },
      { x: 290, y: 500 },
      { x: 610, y: 500 },
    ])
  })
})

describe("isInsideTriangle", () => {
  const triangle = safeTriangle(apex, card, "right")

  test("holds a diagonal toward the card", () => {
    expect(isInsideTriangle(apex, triangle)).toBe(true)
    expect(isInsideTriangle({ x: 260, y: 300 }, triangle)).toBe(true)
  })

  test("not straight down from the row, or behind it", () => {
    expect(isInsideTriangle({ x: 200, y: 200 }, triangle)).toBe(false)
    expect(isInsideTriangle({ x: 150, y: 120 }, triangle)).toBe(false)
  })
})

describe("isAimingMove", () => {
  const at = (x: number, y: number, time: number) => ({ x, y, time })

  test("a quick move toward the card is aiming", () => {
    // 20px in 16ms: 1.25px/ms.
    expect(isAimingMove(at(200, 120, 0), at(212, 136, 16), "right")).toBe(true)
  })

  test("a drift is not", () => {
    // 1px in 16ms: well under the threshold, and toward the card.
    expect(isAimingMove(at(250, 200, 0), at(251, 200, 16), "right")).toBe(false)
  })

  test("the threshold itself still counts", () => {
    const distance = SAFE_TRIANGLE_MIN_SPEED_PX_PER_MS * 100
    expect(isAimingMove(at(0, 0, 0), at(distance, 0, 100), "right")).toBe(true)
  })

  test("a move away from the card's side is not, however fast", () => {
    expect(isAimingMove(at(250, 200, 0), at(230, 220, 16), "right")).toBe(false)
    expect(isAimingMove(at(650, 200, 0), at(670, 220, 16), "left")).toBe(false)
    expect(isAimingMove(at(400, 80, 0), at(410, 60, 16), "bottom")).toBe(false)
    expect(isAimingMove(at(400, 520, 0), at(410, 540, 16), "top")).toBe(false)
  })

  test("a quick move along the card, neither toward nor away, still is", () => {
    // Steep diagonals send moves with no sideways part at all.
    expect(isAimingMove(at(250, 200, 0), at(250, 220, 16), "right")).toBe(true)
  })

  test("a move with nothing to judge passes, and is left to the stop timer", () => {
    expect(isAimingMove(null, at(250, 200, 16), "right")).toBe(true)
    expect(isAimingMove(at(250, 200, 0), at(250, 200, 16), "right")).toBe(true)
    expect(isAimingMove(at(250, 200, 16), at(260, 210, 16), "right")).toBe(true)
  })
})

describe("toCardSide", () => {
  test("reads Radix's data-side, defaulting to right", () => {
    expect(toCardSide("left")).toBe("left")
    expect(toCardSide("top")).toBe("top")
    expect(toCardSide("bottom")).toBe("bottom")
    expect(toCardSide("right")).toBe("right")
    expect(toCardSide(undefined)).toBe("right")
  })
})
