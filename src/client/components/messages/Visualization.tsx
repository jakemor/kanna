import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react"
import { Download, Maximize2, PenLine, Shapes } from "lucide-react"
import { attachFilesToComposer } from "../../app/chatFocusPolicy"
import { hasOpenLayer, resolveEscapePress } from "../../lib/escape-key"
import { saveFile } from "../../lib/visualization-image"
import { fetchVisualizationHeights, pickVisualizationHeight, recordVisualizationHeight, rememberedVisualizationHeights, rememberVisualizationHeights } from "../../lib/visualization-heights"
import { openViewer } from "../../stores/viewerStore"
import { ViewerIconButton, ViewerSurface } from "../viewer/ViewerSurface"
import { useOptionalAppDialog } from "../ui/app-dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip"
import { VisualizationMarkup } from "./VisualizationMarkup"
import { VisualizationSaveDialog } from "./VisualizationSaveDialog"
import { type VisualizationArtifact, VISUALIZATION_EXPAND_BUTTON, VISUALIZATION_INLINE_CAP, visualizationHeight, visualizationLink, visualizationDownload, visualizationWidthBucket } from "../../../shared/visualization"
import { prepareVisualizationDocument, type VisualizationTheme } from "../../../shared/visualization-host"
import { cssColorAlpha, isPngSignature } from "../../../shared/visualization-capture"

/** Read actual host tokens, rather than deriving dark mode from the OS. This also
 * covers custom transcript backgrounds and theme changes while a widget is live. */
export function visualizationTheme(): VisualizationTheme {
  const root = document.documentElement
  const styles = getComputedStyle(root)
  const variables: Record<string, string> = {}
  variables["--font-sans"] = getComputedStyle(document.body).fontFamily
  for (const name of ["background", "foreground", "muted", "muted-foreground", "border"]) {
    const value = styles.getPropertyValue(`--${name}`).trim()
    if (value) variables[`--${name}`] = `hsl(${value})`
  }
  const surface = styles.getPropertyValue("--popover").trim()
  if (surface) variables["--surface"] = `hsl(${surface})`
  for (const name of ["red", "green", "blue", "yellow", "orange", "purple", "pink", "teal"]) {
    const value = styles.getPropertyValue(`--viz-${name}`).trim()
    if (value) variables[`--viz-${name}`] = value
  }
  return { appearance: root.classList.contains("dark") ? "dark" : "light", variables }
}

/** A page is still for this long before its height is taken as the one it settled at. */
const SETTLE_MS = 400
/** After this long loaded, a change of height is the reader's doing (a row opened, a toggle), not the page's. */
const SETTLED_FOR_GOOD_MS = 5000
/** A page that has not drawn itself by now is not going to. */
const CAPTURE_TIMEOUT_MS = 30_000
/** Far past what the canvas limits allow a page to draw. */
const CAPTURE_MAX_BYTES = 128 * 1024 * 1024

/** How far up from the cut an inline page that runs past `VISUALIZATION_INLINE_CAP` fades out. */
const CLIP_FADE_PX = 96

/** The element the transcript scrolls in: the nearest ancestor that scrolls vertically. */
function scrollParent(element: Element | null): HTMLElement | null {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === "auto" || overflowY === "scroll") return node
  }
  return null
}

/** The frame's page, drawn as a PNG (`shared/visualization-capture`). */
export type VisualizationCapture = () => Promise<Blob>

/**
 * What is painted behind the frame, for the image's background: the page's
 * own is transparent. The first opaque one up from the frame, or none, and
 * the page falls back to its theme's `--background`.
 */
function backdropColor(element: Element | null): string | undefined {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor
    if (cssColorAlpha(color) >= 1) return color
  }
  return undefined
}

/**
 * The saved document in its sandboxed frame, as tall as its content. Inline
 * and at full size are the same frame, same sandbox, same document; only
 * what is around it differs.
 *
 * Inline, the page never scrolls (`VISUALIZATION_INLINE_CSS`): the frame is
 * its height, up to `VISUALIZATION_INLINE_CAP`. A page taller than that is
 * cut there and fades out (`onClipChange` says so, for "Show all"). A page
 * that changes height after it loads (a tab, a row opened) changes the
 * frame's, and the reader's place is kept: with the frame's top above the
 * top of the transcript's viewport, the transcript scrolls by the change, so
 * what the reader is looking at below it stays put. Chromium's own scroll
 * anchoring may already have done it, and Safari has none; the scroll is the
 * difference still left, so it is right in both.
 *
 * The frame starts at the height the page last measured at this width, in
 * this browser or another (`lib/visualization-heights`), and holds that box
 * while the document loads, so nothing under it moves when the page comes
 * in. With none measured it starts at the height the agent declared.
 *
 * `fill` is the full view's: the frame takes the height it is put in, and
 * the page gets all of it (`VISUALIZATION_SHELL_FILL_CSS`). Heights are
 * neither read nor recorded then: what a page reports there depends on the
 * pane's height, and says nothing about the transcript's frame.
 */
function VisualizationFrame({ artifact, fill = false, onLoaded, onEscape, onClipChange, captureRef }: {
  artifact: VisualizationArtifact
  fill?: boolean
  onLoaded?: () => void
  /** Inline, whether the page runs past the cap and is cut. */
  onClipChange?: (clipped: boolean) => void
  /** Set to a way to draw the page as a PNG while the frame is mounted. */
  captureRef?: MutableRefObject<VisualizationCapture | null>
  /** Escape was pressed in the frame and the visualization had no use for it. */
  onEscape?: (repeat: boolean) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape
  const [document, setDocument] = useState<string>()
  const [failed, setFailed] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number>()
  const [measured, setMeasured] = useState<number>()
  const [known, setKnown] = useState(() => rememberedVisualizationHeights(artifact.url))
  // What the message handler below reads: it is set up once, for the frame's life.
  const live = useRef({ url: artifact.url, declared: artifact.height, fill, width, measured, known, shown: 0, loadedAt: 0, recordedBucket: 0 })
  Object.assign(live.current, { url: artifact.url, declared: artifact.height, fill, width, measured, known })
  const settleTimer = useRef<number | undefined>(undefined)
  const knownFor = useRef(artifact.url)
  const height = measured ?? (width === undefined ? null : pickVisualizationHeight(known, width)) ?? artifact.height
  const shown = Math.min(height, VISUALIZATION_INLINE_CAP)
  const clipped = !fill && height > VISUALIZATION_INLINE_CAP
  live.current.shown = shown
  /** Where the frame was, just before a height the page reported changed it. */
  const before = useRef<{ scroller: HTMLElement; bottom: number; above: boolean } | null>(null)

  useEffect(() => { onClipChange?.(clipped) }, [clipped, onClipChange])

  // After the frame takes a new height and before it paints: keep what is below in place.
  useLayoutEffect(() => {
    const held = before.current
    before.current = null
    const element = box.current
    if (!held || !element || !held.above) return
    const shift = element.getBoundingClientRect().bottom - held.bottom
    if (Math.abs(shift) >= 0.5) held.scroller.scrollTop += shift
  }, [shown])

  // Before first paint, so the box is the right height from the start.
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    setWidth(element.clientWidth)
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(([entry]) => { if (entry) setWidth(entry.contentRect.width) })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Another browser may have measured this width. Asked once, and only when this one has not.
  const widthKnown = width !== undefined
  useEffect(() => {
    const { width, known } = live.current
    if (fill || width === undefined || known.some(([measuredWidth]) => measuredWidth === visualizationWidthBucket(width))) return
    const controller = new AbortController()
    void fetchVisualizationHeights(artifact.url, controller.signal).then((fromServer) => {
      if (controller.signal.aborted || fromServer.length === 0) return
      // What this browser measured itself stands; the server fills in the other widths.
      const own = new Set(live.current.known.map(([measuredWidth]) => measuredWidth))
      const merged = [...live.current.known, ...fromServer.filter(([measuredWidth]) => !own.has(measuredWidth))].sort((left, right) => left[0] - right[0])
      rememberVisualizationHeights(artifact.url, merged)
      setKnown(merged)
    })
    return () => controller.abort()
  }, [artifact.url, widthKnown, fill])

  useEffect(() => () => window.clearTimeout(settleTimer.current), [])

  useEffect(() => {
    const controller = new AbortController()
    setDocument(undefined)
    setFailed(false)
    setMeasured(undefined)
    // Another document in the same frame (its callers key by URL, so not today) starts from its own heights.
    if (knownFor.current !== artifact.url) setKnown(rememberedVisualizationHeights(artifact.url))
    knownFor.current = artifact.url
    Object.assign(live.current, { loadedAt: 0, recordedBucket: 0 })
    fetch(artifact.url, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("Visualization unavailable")
      const [html, { visualizationFontCss }] = await Promise.all([response.text(), import("./visualization-fonts")])
      if (!controller.signal.aborted) setDocument(prepareVisualizationDocument(html, visualizationTheme(), visualizationFontCss, { fill }))
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [artifact.url, artifact.height, fill])

  useEffect(() => {
    const syncTheme = () => {
      if (!frame.current) return
      const theme = visualizationTheme()
      frame.current.style.colorScheme = theme.appearance
      frame.current.contentWindow?.postMessage({ type: "kanna:theme", theme }, "*")
    }
    const captures = new Map<string, { resolve: (png: Blob) => void, reject: (error: Error) => void, timer: number }>()
    let lastCapture = 0
    const capture: VisualizationCapture = () => new Promise((resolve, reject) => {
      const target = frame.current?.contentWindow
      if (!target) return reject(new Error("The visualization has not loaded yet."))
      const id = `capture-${++lastCapture}`
      const timer = window.setTimeout(() => {
        captures.delete(id)
        reject(new Error("The visualization did not finish drawing."))
      }, CAPTURE_TIMEOUT_MS)
      captures.set(id, { resolve, reject, timer })
      target.postMessage({ type: "kanna:capture", id, background: backdropColor(frame.current) }, "*")
    })
    if (captureRef) captureRef.current = capture
    const onMessage = (event: MessageEvent) => {
      if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow) return
      if (event.data?.type === "kanna:captured") {
        const pending = captures.get(event.data.id)
        if (!pending) return
        captures.delete(event.data.id)
        window.clearTimeout(pending.timer)
        const png: unknown = event.data.png
        if (!(png instanceof Blob) || png.size > CAPTURE_MAX_BYTES) {
          pending.reject(new Error(typeof event.data.error === "string" ? event.data.error.slice(0, 200) : "The visualization could not be drawn."))
          return
        }
        void png.slice(0, 8).arrayBuffer().then((head) => {
          if (isPngSignature(new Uint8Array(head))) pending.resolve(new Blob([png], { type: "image/png" }))
          else pending.reject(new Error("The visualization did not draw a PNG."))
        }, () => pending.reject(new Error("The visualization could not be drawn.")))
      }
      if (event.data?.type === "kanna:ready") syncTheme()
      if (event.data?.type === "kanna:escape") onEscapeRef.current?.(event.data.repeat === true)
      if (event.data?.type === "kanna:resize" && !live.current.fill) {
        const next = visualizationHeight(event.data.height)
        const state = live.current
        // The shell opens by reporting the declared height, before the page
        // has measured anything. Taken as a measurement, it would move a
        // frame that started at its real height away from it and back.
        const opening = next === state.declared && state.measured === undefined
          && state.width !== undefined && pickVisualizationHeight(state.known, state.width) !== null
        if (next === null || opening) return
        const element = box.current, scroller = scrollParent(element)
        if (!state.fill && element && scroller && Math.min(next, VISUALIZATION_INLINE_CAP) !== state.shown) {
          const rect = element.getBoundingClientRect()
          before.current = { scroller, bottom: rect.bottom, above: rect.top < scroller.getBoundingClientRect().top }
        }
        setMeasured(next)
        window.clearTimeout(settleTimer.current)
        settleTimer.current = window.setTimeout(() => {
          const { width, loadedAt, recordedBucket, url, known } = live.current
          if (width === undefined || loadedAt === 0) return
          const bucket = visualizationWidthBucket(width)
          if (recordedBucket === bucket && performance.now() - loadedAt > SETTLED_FOR_GOOD_MS) return
          live.current.recordedBucket = bucket
          const recorded = recordVisualizationHeight(url, known, width, next)
          if (recorded !== known) setKnown(recorded)
        }, SETTLE_MS)
      }
      if (event.data?.type === "kanna:download") {
        const download = visualizationDownload(event.data.download)
        if (download) saveFile(new Blob([download.content], { type: download.mimeType }), download.filename)
      }
      if (event.data?.type === "kanna:link") {
        const url = visualizationLink(event.data.url, window.location.origin)
        if (url) window.open(url, "_blank", "noopener,noreferrer")
      }
    }
    window.addEventListener("message", onMessage)
    const observer = new MutationObserver(syncTheme)
    observer.observe(window.document.documentElement, { attributes: true, attributeFilter: ["class", "style"] })
    syncTheme()
    return () => {
      window.removeEventListener("message", onMessage)
      observer.disconnect()
      if (captureRef?.current === capture) captureRef.current = null
      for (const pending of captures.values()) {
        window.clearTimeout(pending.timer)
        pending.reject(new Error("The visualization was closed."))
      }
    }
  }, [captureRef])

  if (failed) return <p role="alert" className="text-sm text-muted-foreground">This visualization could not be loaded.</p>
  const fade = `linear-gradient(to bottom, #000 calc(100% - ${CLIP_FADE_PX}px), transparent)`
  return (
    <div
      ref={box}
      className={fill ? "h-full min-w-0" : "min-w-0"}
      style={fill ? undefined : clipped ? { height: shown, maskImage: fade, WebkitMaskImage: fade } : { height: shown }}
    >
      {document ? (
        <iframe
          ref={frame}
          title={artifact.title}
          srcDoc={document}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          className="block size-full min-w-0 border-0 bg-transparent"
          style={{ colorScheme: visualizationTheme().appearance }}
          onLoad={() => {
            live.current.loadedAt = performance.now()
            frame.current?.contentWindow?.postMessage({ type: "kanna:theme", theme: visualizationTheme() }, "*")
            onLoaded?.()
          }}
        />
      ) : <p className="text-sm text-muted-foreground">Loading visualization...</p>}
    </div>
  )
}

/**
 * A visualization in the transcript: the frame, bare, as part of the reply,
 * with the way to full size over its top-right corner. The tool description
 * tells whoever writes one to keep that corner clear.
 */
export function Visualization({ artifact }: { artifact: VisualizationArtifact }) {
  const [loaded, setLoaded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const expand = () => openViewer({ kind: "visualization", artifact }, { expanded: true })
  return (
    <div className="visualization relative min-w-0">
      <VisualizationFrame artifact={artifact} onLoaded={() => setLoaded(true)} onClipChange={setClipped} />
      {loaded ? <VisualizationExpandButton onClick={expand} /> : null}
      {loaded && clipped ? <VisualizationShowAllButton onClick={expand} /> : null}
    </div>
  )
}

/**
 * Over the faded bottom of a page cut at `VISUALIZATION_INLINE_CAP`: the rest
 * of it is in the full view, where it has the pane and may scroll.
 */
export function VisualizationShowAllButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="visualization-show-all absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground shadow-xs hover:bg-muted"
    >
      Show all
    </button>
  )
}

/**
 * Opaque, so it reads over whatever the chart has drawn under it, in either
 * theme. The glyph is 14px, not the 16px of the viewer's square buttons: its
 * arrows point at the corners, which a circle does not have.
 */
export function VisualizationExpandButton({ onClick }: { onClick: () => void }) {
  const { size, inset } = VISUALIZATION_EXPAND_BUTTON
  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="Expand"
          onClick={onClick}
          style={{ top: inset, right: inset, width: size, height: size }}
          className="visualization-expand absolute flex items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-xs hover:bg-muted hover:text-foreground [&_svg]:size-3.5"
        >
          <Maximize2 />
        </button>
      </TooltipTrigger>
      <TooltipContent>Expand</TooltipContent>
    </Tooltip>
  )
}

/**
 * A visualization at full size in the viewer. A second copy of the document,
 * loaded fresh: a frame moved in the page loads again anyway, and the one in
 * the transcript is under a chat that goes inert while this is over it. So
 * what was set inline (a tab, a slider) starts over here, and what is set
 * here stays here.
 *
 * The frame fills the card's body, and the page gets the whole of it: its
 * viewport is the pane, so a page laid out to `100vh` fills it, and one
 * taller than the pane scrolls inside the frame, not the card.
 */
export function VisualizationFullView({ artifact, onClose }: { artifact: VisualizationArtifact; onClose: () => void }) {
  const capture = useRef<VisualizationCapture | null>(null)
  // Only the app has a composer to add a marked-up image to; the export viewer has neither it nor this provider.
  const hasComposer = useOptionalAppDialog() !== null
  const [open, setOpen] = useState<{ kind: "save" | "markup"; image: Promise<Blob> } | null>(null)

  // Drawing starts on the click, while the name is being typed, so the file
  // is ready by the time it is confirmed. It is the page as it is now: a tab
  // or a slider set here is in the image.
  const start = (kind: "save" | "markup") => {
    if (open || !capture.current) return
    const image = capture.current()
    image.catch(() => {})
    setOpen({ kind, image })
  }

  return (
    <ViewerSurface
      label={`Visualization: ${artifact.title}`}
      icon={<Shapes />}
      title={artifact.title}
      onClose={onClose}
      // The frame scrolls its page; the body has nothing past it to scroll.
      bodyClassName="overflow-hidden"
      toolbar={(
        <>
          {hasComposer ? <ViewerIconButton label="Mark up and add to prompt" onClick={() => start("markup")}><PenLine /></ViewerIconButton> : null}
          <ViewerIconButton label="Download image" onClick={() => start("save")}><Download /></ViewerIconButton>
        </>
      )}
    >
      {open?.kind === "save" ? (
        <VisualizationSaveDialog title={artifact.title} image={open.image} onClose={() => setOpen(null)} />
      ) : open?.kind === "markup" ? (
        <VisualizationMarkup
          title={artifact.title}
          image={open.image}
          onCancel={() => setOpen(null)}
          onAttach={(file) => {
            if (!attachFilesToComposer([file])) return false
            // Back to the chat, where the image now waits in the composer for the words to go with it.
            setOpen(null)
            onClose()
            return true
          }}
        />
      ) : null}
      <div className="h-full p-4">
        <VisualizationFrame
          artifact={artifact}
          fill
          captureRef={capture}
          // A key pressed in the frame is the frame's, and the card never
          // hears it. The frame hands Escape back when it has no use for it.
          onEscape={(repeat) => {
            const action = resolveEscapePress({ repeat, claimed: hasOpenLayer(), paneOpen: true, canInterrupt: false })
            if (action === "close-pane") onClose()
          }}
        />
      </div>
    </ViewerSurface>
  )
}
