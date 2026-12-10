import { describe, expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import { VISUALIZATION_CANVAS_LAYOUT, VISUALIZATION_CANVAS_SCRIPT } from "./visualization-canvas"
import { VISUALIZATION_CONTROLS_SCRIPT } from "./visualization-controls"

type Point = [number, number]
interface Box { id: string, x: number, y: number, w: number, h: number, shape: string, lines: string[] }
interface Path { from: string, to: string, points: Point[], label: string, labelAt?: Point, arrow: boolean, style: string }
interface Layout { nodes: Box[], edges: Path[], bounds: { x: number, y: number, w: number, h: number } }

// The very source the script ships with, run on its own, with text a fixed width per character.
const canvasLayout = new Function(`${VISUALIZATION_CANVAS_LAYOUT}; return canvasLayout`)() as (spec: unknown, measure: (text: string, size: number, weight: number) => number) => Layout
const measure = (text: string, size: number) => text.length * size * 0.55
const layout = (spec: unknown) => canvasLayout(spec, measure)

const halo = {
  nodes: [
    { id: "app", label: "App opens", sub: "app_launch" },
    { id: "intro", label: "Intro" },
    { id: "bell", label: "Bell page" },
    { id: "gate", label: "Apple Pay set up?", shape: "diamond" },
    { id: "safari", label: "Safari plans" },
    { id: "inapp", label: "In-app plans" },
    { id: "note", label: "Trial copy shown to everyone in this mock", shape: "note" },
  ],
  edges: [
    { from: "app", to: "intro" },
    { from: "intro", to: "bell" },
    { from: "bell", to: "intro", label: "back" },
    { from: "bell", to: "gate", label: "Try for $0.00" },
    { from: "bell", to: "inapp", label: "Continue in app" },
    { from: "gate", to: "safari", label: "Yes" },
    { from: "gate", to: "inapp", label: "No" },
    { from: "safari", to: "inapp", label: "back to app", style: "dashed", constraint: false },
    { from: "intro", to: "note", style: "dotted" },
  ],
}

const node = (l: Layout, id: string) => l.nodes.find(n => n.id === id)!
const edge = (l: Layout, from: string, to: string) => l.edges.find(e => e.from === from && e.to === to)!
const centre = (n: Box) => [n.x + n.w / 2, n.y + n.h / 2]

describe("canvasLayout", () => {
  test("lays a flow out in levels, a decision's branches side by side", () => {
    const l = layout(halo)
    const [app, intro, bell, gate, safari, inapp] = ["app", "intro", "bell", "gate", "safari", "inapp"].map(id => node(l, id))
    // Each step a level below the one before it.
    expect(app!.y).toBeLessThan(intro!.y)
    expect(intro!.y).toBeLessThan(bell!.y)
    expect(bell!.y).toBeLessThan(gate!.y)
    // Both answers on one level, one each side of the question.
    expect(safari!.y).toBe(inapp!.y)
    expect(centre(safari!)[0]).toBeLessThan(centre(gate!)[0])
    expect(centre(inapp!)[0]).toBeGreaterThan(centre(gate!)[0])
    // The spine runs straight: the long edge from the bell page does not pull it aside.
    expect(centre(bell!)[0]).toBeCloseTo(centre(gate!)[0]!)
    expect(edge(l, "intro", "bell").points).toHaveLength(2)
    expect(gate!.shape).toBe("diamond")
  })

  test("routes a back edge and a skip round the side, and a return path across", () => {
    const l = layout(halo)
    // Back up to the intro: out of the bell page's left side, round, into the intro's.
    const back = edge(l, "bell", "intro").points
    expect(Math.min(...back.map(p => p[0]))).toBeLessThan(node(l, "intro").x)
    expect(back.at(-1)![0]).toBeCloseTo(node(l, "intro").x)
    expect(back.at(-1)![1]).toBeCloseTo(centre(node(l, "intro"))[1]!)
    // Clear of everything on the levels it passes, not of the whole diagram.
    expect(Math.min(...back.map(p => p[0]))).toBeLessThan(Math.min(node(l, "intro").x, node(l, "bell").x))
    // Past the question to the in-app plans: round the right, clear of the diamond.
    const skip = edge(l, "bell", "inapp").points
    const gate = node(l, "gate")
    expect(Math.max(...skip.map(p => p[0]))).toBeGreaterThan(gate.x + gate.w)
    expect(skip.at(-1)![0]).toBeCloseTo(node(l, "inapp").x + node(l, "inapp").w)
    // A loose edge between the two answers goes straight across, with room for its label.
    const across = edge(l, "safari", "inapp")
    expect(across.points).toHaveLength(2)
    expect(across.points[0]![1]).toBe(across.points[1]![1])
    expect(node(l, "inapp").x - (node(l, "safari").x + node(l, "safari").w)).toBeGreaterThanOrEqual(measure("back to app", 13) + 12)
    // The question's answers leave from its side corners.
    const near = (p: Point, q: Point) => { expect(p[0]).toBeCloseTo(q[0]); expect(p[1]).toBeCloseTo(q[1]) }
    near(edge(l, "gate", "safari").points[0]!, [gate.x, gate.y + gate.h / 2])
    near(edge(l, "gate", "inapp").points[0]!, [gate.x + gate.w, gate.y + gate.h / 2])
  })

  test("keeps a note beside what it annotates, joined without an arrow", () => {
    const l = layout(halo)
    const note = node(l, "note"), intro = node(l, "intro")
    expect(centre(note)[1]).toBeCloseTo(centre(intro)[1]!)
    expect(note.x).toBeGreaterThan(intro.x + intro.w)
    expect(edge(l, "intro", "note").arrow).toBe(false)
    expect(note.lines.length).toBeGreaterThan(1)
  })

  test("every edge is orthogonal and every label sits on its edge", () => {
    for (const direction of ["down", "right"]) {
      const l = layout({ ...halo, direction })
      for (const e of l.edges) {
        for (let i = 1; i < e.points.length; i++) {
          const [a, b] = [e.points[i - 1]!, e.points[i]!]
          expect(a[0] === b[0] || a[1] === b[1]).toBe(true)
        }
        if (!e.label) continue
        const on = e.points.slice(1).some((b, i) => {
          const a = e.points[i]!
          return Math.min(a[0], b[0]) <= e.labelAt![0] && e.labelAt![0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= e.labelAt![1] && e.labelAt![1] <= Math.max(a[1], b[1])
        })
        expect(on).toBe(true)
      }
      // The bounds hold every node.
      for (const n of l.nodes) {
        expect(n.x).toBeGreaterThanOrEqual(l.bounds.x)
        expect(n.x + n.w).toBeLessThanOrEqual(l.bounds.x + l.bounds.w)
      }
    }
  })

  test("right runs the levels left to right", () => {
    const l = layout({ ...halo, direction: "right" })
    expect(node(l, "app").x).toBeLessThan(node(l, "intro").x)
    expect(node(l, "bell").x).toBeLessThan(node(l, "gate").x)
    expect(node(l, "safari").x).toBe(node(l, "inapp").x)
    // A label between levels gets the room to be read.
    expect(node(l, "gate").x - (node(l, "bell").x + node(l, "bell").w)).toBeGreaterThanOrEqual(measure("Try for $0.00", 13) + 12)
  })

  test("places nothing itself when every node has x and y, and routes between them", () => {
    const l = layout({
      nodes: [{ id: "a", label: "Client", x: 0, y: 0 }, { id: "b", label: "API", x: 300, y: 0 }, { id: "c", label: "Database", x: 300, y: 200 }],
      edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "a", to: "c", via: [[60, 260]] }],
    })
    expect(node(l, "b")).toMatchObject({ x: 300, y: 0 })
    expect(edge(l, "a", "b").points[0]).toEqual([node(l, "a").w, 20])
    expect(edge(l, "b", "c").points[0]![1]).toBe(40)
    // Through the waypoint, turning at right angles.
    const via = edge(l, "a", "c").points
    expect(via).toContainEqual([60, 260])
    for (let i = 1; i < via.length; i++) expect(via[i - 1]![0] === via[i]![0] || via[i - 1]![1] === via[i]![1]).toBe(true)
  })

  test("drops what it cannot draw rather than failing", () => {
    const l = layout({ nodes: [{ id: "a" }, { id: "a" }, null, { label: "no id" }], edges: [{ from: "a", to: "a" }, { from: "a", to: "missing" }, null] })
    expect(l.nodes.map(n => n.id)).toEqual(["a"])
    expect(l.edges).toEqual([])
    expect(layout({}).nodes).toEqual([])
  })

  test("sizes a node to its label, and a decision to fit its words", () => {
    const l = layout({ nodes: [{ id: "a", label: "Go" }, { id: "b", label: "A much longer label here" }, { id: "c", label: "Apple Pay set up on this iPhone?", shape: "diamond" }] })
    expect(node(l, "a").w).toBe(88)
    expect(node(l, "b").w).toBeGreaterThan(measure("A much longer label here", 14) + 30)
    expect(node(l, "c").lines.length).toBe(2)
    expect(node(l, "c").w).toBeGreaterThanOrEqual(Math.max(...node(l, "c").lines.map(line => measure(line, 14))) * 2)
  })

  // Every node apart: none overlaps another, so none is lost under one.
  const apart = (l: Layout) => {
    for (const n of l.nodes) for (const key of ["x", "y", "w", "h"] as const) expect(Number.isFinite(n[key])).toBe(true)
    for (const e of l.edges) for (const p of e.points) expect(Number.isFinite(p[0]) && Number.isFinite(p[1])).toBe(true)
    for (const key of ["x", "y", "w", "h"] as const) expect(Number.isFinite(l.bounds[key])).toBe(true)
    for (const [i, a] of l.nodes.entries()) for (const b of l.nodes.slice(i + 1)) {
      expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true)
    }
  }

  test("a cycle closed by two loose edges, through a node no constraining edge touches", () => {
    // The spec that drew every node piled on the origin: pulling the parent
    // level with the follower pushed the chain down, which pulled the follower
    // down, round and round, until the levels went empty and y came out NaN.
    const l = layout({
      nodes: [
        { id: "parent", label: "Parent chat" },
        { id: "stub", label: "Stub chat", sub: "hidden, remote: {peer, chatId}" },
        { id: "follower", label: "Follower", sub: "long-polls the outbox" },
        { id: "api", label: "/api/peer/*", sub: "bearer token from pairing" },
        { id: "child", label: "Child chat", sub: "ordinary local chat" },
        { id: "outbox", label: "Report outbox", sub: "saved to disk" },
      ],
      edges: [
        { from: "parent", to: "stub", label: "create_chat(machine)" },
        { from: "stub", to: "api", label: "POST /chats" },
        { from: "api", to: "child" },
        { from: "child", to: "outbox", label: "turn ends" },
        { from: "outbox", to: "follower", style: "dashed", label: "GET /reports", constraint: false },
        { from: "follower", to: "parent", style: "dashed", label: "report", constraint: false },
      ],
    })
    apart(l)
    const ids = ["parent", "stub", "api", "child", "outbox"]
    for (let i = 1; i < ids.length; i++) expect(node(l, ids[i - 1]!).y).toBeLessThan(node(l, ids[i]!).y)
    // The follower sits level with the outbox it polls, and the report goes back up round the side.
    expect(node(l, "follower").y).toBe(node(l, "outbox").y)
    const up = edge(l, "follower", "parent").points
    expect(Math.min(...up.map(p => p[0]))).toBeLessThan(Math.min(...l.nodes.map(n => n.x)))
  })

  test("a node no edge ranks still gets a place of its own", () => {
    const l = layout({
      nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }, { id: "d", label: "D" }],
      edges: [{ from: "a", to: "b" }, { from: "c", to: "d", constraint: false }, { from: "d", to: "c", constraint: false }],
    })
    apart(l)
  })

  test("a layout that fails sets each node out in turn rather than piling them up", () => {
    // A measure that throws once, inside the level layout (a label between levels, read only when the flow runs right).
    let thrown = false
    const flaky = (text: string, size: number) => {
      if (size === 13 && !thrown) { thrown = true; throw new Error("measure failed") }
      return measure(text, size)
    }
    const l = canvasLayout({ direction: "right", nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], edges: [{ from: "a", to: "b", label: "go" }, { from: "b", to: "c" }] }, flaky)
    expect(thrown).toBe(true)
    apart(l)
    expect(node(l, "a").x).toBeLessThan(node(l, "b").x)
    expect(edge(l, "a", "b").points.length).toBeGreaterThan(1)
  })

  // What the console hears while `run` runs.
  const warnings = (run: () => void) => {
    const heard: string[] = [], original = console.warn
    console.warn = (message: string) => { heard.push(message) }
    try { run() } finally { console.warn = original }
    return heard
  }

  test("a cycle of plain edges, nothing marked loose, is broken for levels and drawn", () => {
    const l = layout({
      nodes: [{ id: "a", label: "Plan" }, { id: "b", label: "Build" }, { id: "c", label: "Test" }, { id: "d", label: "Ship" }],
      edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "c", to: "a", label: "fails" }, { from: "c", to: "d" }],
    })
    apart(l)
    expect(node(l, "a").y).toBeLessThan(node(l, "b").y)
    expect(node(l, "c").y).toBeLessThan(node(l, "d").y)
    // The edge that closes it goes back up, round the side.
    const back = edge(l, "c", "a").points
    expect(back[0]![1]).toBeGreaterThan(back.at(-1)![1])
  })

  test("an edge to a node that is not there is skipped, and the console says so", () => {
    let l!: Layout
    const heard = warnings(() => { l = layout({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "gone" }] }) })
    expect(l.edges.map(e => e.to)).toEqual(["b"])
    expect(heard).toEqual(["kanna.canvas: edge b -> gone skipped: no node with id gone"])
    apart(l)
  })

  test("x and y on only some nodes: all are laid out, rather than some piled at the origin", () => {
    let l!: Layout
    const heard = warnings(() => {
      l = layout({ nodes: [{ id: "a", x: 0, y: 0 }, { id: "b" }, { id: "c", x: 300, y: 0 }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }] })
    })
    apart(l)
    expect(node(l, "a").y).toBeLessThan(node(l, "b").y)
    expect(heard[0]).toContain("x and y ignored: b have none")
  })

  test("a layout that fails draws the nodes as a grid, edges and all", () => {
    let calls = 0
    // Fine while the nodes are sized, then failing inside the level layout.
    const failing = (text: string, size: number) => { if (size === 13 && ++calls > 0) throw new Error("measure failed"); return measure(text, size) }
    let l!: Layout
    const ids = ["a", "b", "c", "d", "e"]
    const heard = warnings(() => {
      l = canvasLayout({ direction: "right", nodes: ids.map(id => ({ id })), edges: [{ from: "a", to: "b", label: "go" }, { from: "d", to: "e" }] }, (text, size) => size === 13 ? failing(text, size) : measure(text, size))
    })
    expect(heard.some(message => message.includes("drawn as a grid"))).toBe(true)
    apart(l)
    // Three to a row for five nodes: two rows, not one long line.
    expect(new Set(l.nodes.map(n => n.y)).size).toBe(2)
    expect(edge(l, "d", "e").points.length).toBeGreaterThan(1)
  })
})

const canvasHeight = new Function(`${VISUALIZATION_CANVAS_LAYOUT}; return canvasHeight`)() as (bounds: { w: number, h: number }, width: number, inset: number, room: number) => number

describe("canvasHeight", () => {
  const tall = { w: 900, h: 800 }
  test("inline, as tall as the diagram fitted to the column, within 200 to 600", () => {
    // 900 wide in 660 of column: fitted at 0.733, so 800 * 0.733 = 587.
    expect(canvasHeight(tall, 700, 40, NaN)).toBe(587)
    expect(canvasHeight({ w: 300, h: 100 }, 700, 40, NaN)).toBe(200)
    expect(canvasHeight({ w: 400, h: 2000 }, 700, 40, NaN)).toBe(600)
    // Too wide to read fitted: room for 90%, up to 480.
    expect(canvasHeight({ w: 1600, h: 300 }, 320, 40, NaN)).toBe(270)
  })

  test("in the full view, the rest of the pane, however the diagram is shaped", () => {
    // The screenshot's case: about 1,000px of pane under a 470px canvas.
    expect(canvasHeight(tall, 1600, 40, 880)).toBe(880)
    expect(canvasHeight({ w: 300, h: 100 }, 1600, 40, 880)).toBe(880)
    expect(canvasHeight(tall, 1600, 40, 1400.4)).toBe(1400)
    // A canvas far down a long page still gets a usable height.
    expect(canvasHeight(tall, 1600, 40, 90)).toBe(320)
  })

  test("the script grows only the page's last canvas, and only when the host says it is the full view", () => {
    expect(VISUALIZATION_CANVAS_SCRIPT).toContain("document.documentElement.getAttribute('data-kanna-view') !== 'full'")
    expect(VISUALIZATION_CANVAS_SCRIPT).toContain("return all[all.length - 1] === element;")
    expect(VISUALIZATION_CANVAS_SCRIPT).not.toMatch(/innerHeight\s*[<>]/)
    expect(VISUALIZATION_CANVAS_SCRIPT).toContain("addEventListener('resize', resized)")
  })
})

describe("kanna.canvas", () => {
  test("ships in the controls script, so old documents get it at load", () => {
    expect(VISUALIZATION_CONTROLS_SCRIPT).toContain(VISUALIZATION_CANVAS_SCRIPT)
    // No template slot left unfilled in the source a document runs.
    expect(VISUALIZATION_CANVAS_SCRIPT).not.toContain("${")
  })

  test("survives the saved bootstrap assigning window.kanna after it", () => {
    const window: Record<string, unknown> = {}
    const document = { createElement: () => ({ getContext: () => ({}) }) }
    runInNewContext(`${VISUALIZATION_CANVAS_SCRIPT}; window.kanna = { download() { return 'saved' } };`, { window, document, Element: class {} }, { filename: "canvas.js" })
    const kanna = window.kanna as { canvas: unknown, download: () => string }
    expect(typeof kanna.canvas).toBe("function")
    expect(kanna.download()).toBe("saved")
  })
})
