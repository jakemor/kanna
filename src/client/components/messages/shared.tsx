import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react"
import { toJsxRuntime } from "hast-util-to-jsx-runtime"
import { Link, useInRouterContext } from "react-router-dom"
import { parseChatLink } from "../../../shared/chat-links"
import { chatIdFromChatPath } from "../../lib/chat-open"
import { useChatReferenceActions } from "../chat-ui/chat-reference"
import { Fragment } from "react"
import { jsx, jsxs } from "react/jsx-runtime"
import { parseTranscriptMarkdown } from "../../lib/markdown-cache"
import {
  ArrowDownToLine,
  CheckLine,
  ChevronRight,
  ListTodo,
  Map,
  MessageCircleQuestion,
  FileSearchCorner,
  Pencil,
  Radar,
  Search,
  SquareX,
  Terminal,
  ToyBrick,
  Workflow,
  type LucideIcon,
  File,
  FilePen,
  FilePlusCorner,
  FileX,
} from "lucide-react"
import { CopyButton } from "../ui/copy-button"
import { cn } from "../../lib/utils"
import { isDisplayUrl } from "../../../shared/display-tools"
import { localPathFromHref, replyFileType, type ReplyFile } from "../../../shared/reply-files"
import { parseLocalFileLink } from "../../lib/pathUtils"
import { openAttachment } from "../viewer/attachmentActions"
import { useTranscriptRenderOptions } from "./render-context"

export type OpenLocalLinkTarget = {
  path: string
  line?: number
  column?: number
  clientX?: number
  clientY?: number
  trigger?: "click" | "contextmenu"
}

/** The copies of local files the reply being drawn shows or links to. See `reply-files.ts`. */
export const ReplyFilesContext = createContext<ReplyFile[] | undefined>(undefined)

function useReplyFile(href: string | undefined) {
  const files = useContext(ReplyFilesContext)
  const path = localPathFromHref(href)
  return { path, file: path ? files?.find((file) => file.path === path) : undefined }
}

/** A local file there is no copy of: gone, or one Kanna would not take. Its name and path, in place of a broken image or a dead link. */
function MissingFile({ path, children }: { path: string; children: ReactNode }) {
  return (
    <span className="text-muted-foreground">
      {children}{children && " "}
      <span className="font-mono text-xs">
        {/* Each segment is a box, so a line breaks between them first, and inside one only when it is wider than the line. */}
        {(path.match(/[/\\]*[^/\\]+[/\\]*/g) ?? [path]).map((segment, index) => (
          <span key={index} className="inline-block max-w-full wrap-anywhere">{segment}</span>
        ))}
      </span>
    </span>
  )
}

function MarkdownImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const { path, file } = useReplyFile(src)
  const [broken, setBroken] = useState(false)
  if (!path) return <img src={src} alt={alt} title={title} />
  if (!file || broken) return <MissingFile path={path}>{alt}</MissingFile>
  if (file.kind === "video") {
    return <video src={file.url} controls preload="metadata" className="max-h-96 max-w-full rounded-[10px] border border-border" onError={() => setBroken(true)} aria-label={alt || file.name} />
  }
  return (
    <a href={file.url} target="_blank" rel="noreferrer noopener" className={file.kind === "image" ? "inline-block max-w-full" : linkClassName} onClick={(event) => openAttachment(event, file)}>
      {file.kind === "image"
        ? <img src={file.url} alt={alt || file.name} title={title} className="m-0 block max-h-96 max-w-full rounded-[10px] shadow-md" onError={() => setBroken(true)} />
        : alt || file.name}
    </a>
  )
}

const linkClassName = "transition-all underline decoration-2 text-logo decoration-logo/50 hover:text-logo/70"

type OpenLocalLinkHandler = (target: OpenLocalLinkTarget) => void

const defaultOpenLocalLink: OpenLocalLinkHandler = () => {}

const OpenLocalLinkContext = createContext<OpenLocalLinkHandler>(defaultOpenLocalLink)

export function OpenLocalLinkProvider({
  children,
  onOpenLocalLink,
}: {
  children: ReactNode
  onOpenLocalLink?: OpenLocalLinkHandler
}) {
  return (
    <OpenLocalLinkContext.Provider value={onOpenLocalLink ?? defaultOpenLocalLink}>
      {children}
    </OpenLocalLinkContext.Provider>
  )
}

// Tool icon mapping - shared between ToolCallMessage and SystemMessage
export const toolIcons: Record<string, LucideIcon> = {
  Task: ListTodo,
  TaskOutput: ListTodo,
  Bash: Terminal,
  Glob: Search,
  Grep: Search,
  ExitPlanMode: Map,
  Read: File,
  Edit: FilePen,
  Write: FilePlusCorner,
  Delete: FileX,
  NotebookEdit: Pencil,
  WebFetch: ArrowDownToLine,
  TodoWrite: CheckLine,
  WebSearch: Search,
  KillShell: SquareX,
  AskUserQuestion: MessageCircleQuestion,
  Skill: FileSearchCorner,
  EnterPlanMode: Map,
  // As the Tasks and Workflow widgets draw them.
  Workflow,
  Monitor: Radar,
}

export const defaultToolIcon: LucideIcon = ToyBrick

// Get icon for a tool.
export function getToolIcon(toolName: string): LucideIcon {
  if (toolIcons[toolName]) {
    return toolIcons[toolName]
  }
  return defaultToolIcon
}

// Container for meta-style messages (system, tool, result)
export function MetaRow({ children, className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div className={cn("flex gap-3 justify-start items-center", className)} {...props}>
      {children}
    </div>
  )
}

/**
 * The 20px slot a tool row's mark sits in, its 16px icon centred: the row
 * ToolCallMessage draws, a report's line.
 */
export function MetaIconSlot({ children }: { children: ReactNode }) {
  return <div className="w-5 h-5 relative flex shrink-0 items-center justify-center">{children}</div>
}

// Content row with consistent text styling
export function MetaContent({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-center gap-1.5 text-xs", className)}>
      {children}
    </div>
  )
}

// Bold label text
export function MetaLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-medium text-foreground/80", className)}>{children}</span>
}

// Muted text
export function MetaText({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>
}

// Expandable row with chevron
interface ExpandableRowProps {
  children: ReactNode
  expandedContent: ReactNode
  /** Beside the chevron while open, mounted only then, as `expandedContent` is. */
  expandedMeta?: ReactNode
  defaultExpanded?: boolean
}

export function ExpandableRow({ children, expandedContent, expandedMeta, defaultExpanded = false }: ExpandableRowProps) {
  const [expanded, setExpanded] = useState(defaultExpanded)

  return (
    <div className="flex flex-col w-full">

      <button
        onClick={() => setExpanded(!expanded)}
        className={`group/expandable-row cursor-pointer grid grid-cols-[auto_1fr] items-center gap-1 text-sm ${!expanded ? "hover:opacity-60 transition-opacity" : ""}`}
      >
        <div className="grid grid-cols-[auto_1fr] items-center gap-1.5">
          {children}
        </div>
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            className={`h-4.5 w-4.5 shrink-0 text-muted-icon translate-y-[0.5px] transition-all duration-200 opacity-0 group-hover/expandable-row:opacity-100 ${expanded ? "rotate-90 opacity-100" : ""}`}
          />
          {expanded && expandedMeta}
        </span>
      </button>
      {expanded && expandedContent}
    </div>
  )
}

// Code block for expanded content
export function MetaCodeBlock({ label, children, copyText }: { label: ReactNode; children: ReactNode; copyText?: string }) {
  const textContent = copyText ?? extractText(children)

  return (
    <div>
      <span className="font-medium text-muted-foreground">{label}</span>
      <div className="relative group/codeblock">
        <pre className="my-1 text-xs font-mono whitespace-no-wrap break-all bg-muted border border-border  rounded-lg p-2 max-h-64 overflow-auto w-full">
          {children}
        </pre>
        <CopyButton
          text={textContent}
          className="absolute top-[4px] right-[4px] z-10 h-6.5 w-6.5 rounded-sm text-muted-foreground opacity-0 group-hover/codeblock:opacity-100 transition-opacity"
          checkClassName="h-3.5 w-3.5 text-green-400"
        />
      </div>
    </div>
  )
}

// Pill/badge for tags
export function MetaPill({ children, icon: Icon, className }: { children: ReactNode; icon?: LucideIcon; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 px-2 py-1 bg-muted border border-border  rounded-full", className)}>
      {Icon && <Icon className="h-3 w-3 text-muted-foreground" />}
      {children}
    </span>
  )
}

// Container with vertical line on the left
export function VerticalLineContainer({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("grid grid-cols-[auto_1fr] gap-2 min-w-0", className)}>
      <div className=" min-w-5 flex flex-col relative items-center justify-center">
        <div className="min-h-full w-[1px] bg-muted-foreground/20" />
      </div>
      <div className="-ml-[1px] min-w-0 overflow-hidden">
        {children}
      </div>
    </div>
  )
}

// Helper function to extract text content from ReactNode
function extractText(node: ReactNode): string {
  if (typeof node === "string") {
    return node
  }
  if (typeof node === "number") {
    return String(node)
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join("")
  }
  if (node && typeof node === "object" && "props" in node) {
    const props = node.props as { children?: ReactNode }
    return extractText(props.children)
  }
  return ""
}

type MarkdownChildNode = ReturnType<typeof Children.toArray>[number]

function withChildClassName(node: MarkdownChildNode, className: string): MarkdownChildNode {
  if (!isValidElement<{ className?: string }>(node)) {
    return node
  }

  return cloneElement(node, {
    className: cn(node.props.className, className),
  })
}

// Markdown component overrides
export const markdownComponents = {
  h1: ({ children }: { children?: ReactNode }) => (
    <h1 className="text-[20px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h1>
  ),
  h2: ({ children }: { children?: ReactNode }) => (
    <h2 className="text-[18px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h2>
  ),
  h3: ({ children }: { children?: ReactNode }) => (
    <h3 className="text-[16px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h3>
  ),
  h4: ({ children }: { children?: ReactNode }) => (
    <h4 className="text-[16px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h4>
  ),
  h5: ({ children }: { children?: ReactNode }) => (
    <h5 className="text-[16px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h5>
  ),
  h6: ({ children }: { children?: ReactNode }) => (
    <h6 className="text-[16px] font-normal leading-tight mt-5 mb-3 first:mt-0 last:mb-0">{children}</h6>
  ),

  pre: ({ children, ...props }: ComponentPropsWithoutRef<"pre">) => {
    const textContent = extractText(children)

    return (
      <div className="relative overflow-x-auto max-w-full min-w-0 no-code-highlight group/pre">
        <pre className="min-w-0 rounded-xl py-2.5 px-3.5 [.no-pre-highlight_&]:bg-background" {...props}>{children}</pre>
        <CopyButton
          text={textContent}
          className="absolute top-[35px] -translate-y-[50%] -translate-x-[1px] rounded-md right-1.5 h-8 w-8 text-muted-foreground opacity-0 group-hover/pre:opacity-100 transition-opacity"
        />
      </div>
    )
  },

  code: ({ children, className, ...props }: ComponentPropsWithoutRef<"code">) => {
    const isInline = !className
    if (isInline) {
      return <code className="break-all px-1 bg-border/60 dark:[.no-pre-highlight_&]:bg-background dark:[.text-pretty_&]:bg-neutral [.no-code-highlight_&]:!bg-transparent py-0.5 rounded text-sm whitespace-wrap" {...props}>{children}</code>
    }
    return (
      <code className="block text-xs whitespace-pre" {...props}>
        {children}
      </code>
    )
  },

  table: ({ children, ...props }: ComponentPropsWithoutRef<"table">) => (
    <div className="border border-border  rounded-xl overflow-x-auto">
      <table className="table-auto min-w-full divide-y divide-border bg-surface" {...props}>{children}</table>
    </div>
  ),

  tbody: ({ children, ...props }: ComponentPropsWithoutRef<"tbody">) => (
    <tbody className="divide-y divide-border" {...props}>{children}</tbody>
  ),

  th: ({ children, ...props }: ComponentPropsWithoutRef<"th">) => (
    <th className="text-left text-xs uppercase text-muted-foreground tracking-wider p-2 pl-0 first:pl-3 bg-muted dark:bg-card [&_*]:font-semibold" {...props}>{children}</th>
  ),
  td: ({ children, ...props }: ComponentPropsWithoutRef<"td">) => (
    <td className="text-left    p-2 pl-0 first:pl-3 [&_*]:font-normal " {...props}>{children}</td>
  ),

  p: ({ children, ...props }: ComponentPropsWithoutRef<"p">) => (
    <p className="break-words mt-5 mb-3 first:mt-0 last:mb-0" {...props}>{children}</p>
  ),

  blockquote: ({ children, ...props }: ComponentPropsWithoutRef<"blockquote">) => (
    (() => {
      const childNodes = Children.toArray(children)

      const firstChild = childNodes[0]
      if (firstChild !== undefined) {
        childNodes[0] = withChildClassName(firstChild, "mt-0")
      }

      const lastIndex = childNodes.length - 1
      const lastChild = childNodes[lastIndex]
      if (lastChild !== undefined) {
        childNodes[lastIndex] = withChildClassName(lastChild, "mb-0")
      }

      return (
        <blockquote
          className="my-2 mt-5 mb-3 first:mt-0 last:mb-0 border-l-2 border-border/80 pl-2 text-muted-foreground"
          {...props}
        >
          {childNodes}
        </blockquote>
      )
    })()
  ),

  a: ({ children, ...props }: ComponentPropsWithoutRef<"a">) => (
    <a
      className="transition-all underline decoration-2 text-logo decoration-logo/50 hover:text-logo/70 dark:text-logo dark:decoration-logo/70 dark:hover:text-logo/60 dark:hover:decoration-logo/40 "
      target="_blank"
      rel="noopener noreferrer"
      {...props}
    >
      {children}
    </a>
  ),
}

export function createMarkdownComponents(options?: {
  onOpenLocalLink?: OpenLocalLinkHandler
}) {
  return {
    ...markdownComponents,
    img: MarkdownImage,
    a: ({ children, href, onClick, ...props }: ComponentPropsWithoutRef<"a">) => {
      const contextOpenLocalLink = useContext(OpenLocalLinkContext)
      const onOpenLocalLink = options?.onOpenLocalLink ?? contextOpenLocalLink
      const renderOptions = useTranscriptRenderOptions()
      const inRouter = useInRouterContext()
      const chatOrigin = renderOptions.localLinkMode === "text"
        ? renderOptions.sourceOrigin ?? undefined
        : typeof window === "undefined" ? undefined : window.location.origin
      const chatLink = parseChatLink(href, chatOrigin)
      const chatActions = useChatReferenceActions()
      const { path: localPath, file } = useReplyFile(href)
      if (chatLink) {
        const className = linkClassName
        // Standalone exports have no Kanna router to resolve a chat against.
        if (renderOptions.localLinkMode === "text") return <span className={className}>{children}</span>
        const linkedChatId = chatIdFromChatPath(chatLink)
        // On a chat page a chat link opens the way a chat's card does
        // (`useOpenChat`): in the previewer, and a tab for
        // Cmd/Ctrl-click or the middle button. It stays a real link, so it
        // still copies and shows its address. Shift and Alt are left to the
        // browser, which has its own meanings for them.
        const openChat = chatActions && linkedChatId
          ? (event: React.MouseEvent<HTMLAnchorElement>) => {
              if (event.defaultPrevented || event.shiftKey || event.altKey || event.button > 1) return
              event.preventDefault()
              chatActions.onOpenChat(linkedChatId)
            }
          : undefined
        const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
          onClick?.(event)
          openChat?.(event)
        }
        return inRouter ? (
          <Link {...props} className={className} to={chatLink} onClick={handleClick} onAuxClick={openChat}>{children}</Link>
        ) : (
          <a {...props} className={className} href={chatLink} onClick={handleClick} onAuxClick={openChat}>{children}</a>
        )
      }
      if (file) {
        return <a href={file.url} target="_blank" rel="noreferrer noopener" className={linkClassName} onClick={(event) => openAttachment(event, file)}>{children}</a>
      }
      // An agent links to a file it has sent by the address the tool gave it. That is ours, not a path.
      const parsedLocalLink = href && isDisplayUrl(href) && href.startsWith("/api/") ? null : parseLocalFileLink(href)
      // A relative one would open a page of Kanna's that does not exist. An
      // absolute one still opens on the machine.
      if (localPath && !parsedLocalLink && replyFileType(localPath)) return <MissingFile path={localPath}>{children}</MissingFile>

      if (parsedLocalLink && renderOptions.localLinkMode === "text") {
        return (
          <span className="transition-all underline decoration-2 text-logo decoration-logo/50">
            {children}
          </span>
        )
      }

      return (
        <a
          className="transition-all underline decoration-2 text-logo decoration-logo/50 hover:text-logo/70 dark:text-logo dark:decoration-logo/70 dark:hover:text-logo/60 dark:hover:decoration-logo/40 "
          href={href}
          target={parsedLocalLink ? undefined : "_blank"}
          rel={parsedLocalLink ? undefined : "noopener noreferrer"}
          onClick={(event) => {
            onClick?.(event)
            if (event.defaultPrevented || !parsedLocalLink || onOpenLocalLink === defaultOpenLocalLink) return
            event.preventDefault()
            onOpenLocalLink({
              ...parsedLocalLink,
              clientX: event.clientX,
              clientY: event.clientY,
              trigger: "click",
            })
          }}
          onContextMenu={(event) => {
            if (!parsedLocalLink || onOpenLocalLink === defaultOpenLocalLink) return
            event.preventDefault()
            onOpenLocalLink({
              ...parsedLocalLink,
              clientX: event.clientX,
              clientY: event.clientY,
              trigger: "contextmenu",
            })
          }}
          {...props}
        >
          {children}
        </a>
      )
    },
  }
}

const transcriptMarkdownComponents = createMarkdownComponents()

// Markdown renderer for transcript content, with the components object
// hoisted to module scope so streaming rerenders reuse the same component
// types instead of remounting the rendered tree.
/**
 * Memoized on `text` alone: parsing markdown is the most expensive thing the
 * transcript does per row, and the viewport re-renders on every scroll event.
 * Without this, scrolling a long chat re-parses every visible message per
 * frame, and a streaming answer re-parses its whole body on every token.
 *
 * Does not use `<Markdown>`: that parses inside render on every mount, so
 * reopening a chat re-parsed every message. The tree comes from a cache
 * keyed by text (`lib/markdown-cache.ts`) and only the hast-to-JSX step
 * runs here. The `toJsxRuntime` options are the ones react-markdown uses.
 */
export const TranscriptMarkdown = memo(function TranscriptMarkdown({ text }: { text: string }) {
  return toJsxRuntime(parseTranscriptMarkdown(text), {
    Fragment,
    components: transcriptMarkdownComponents,
    ignoreInvalidStyle: true,
    jsx,
    jsxs,
    passKeys: true,
    passNode: true,
  })
})
