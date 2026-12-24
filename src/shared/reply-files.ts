import type { DisplayAttachment } from "./display-tools"

/**
 * A local file an agent's reply shows or links to in Markdown, copied into the
 * chat's media when the reply was written. `path` is the file as the Markdown
 * names it, read by `localPathFromHref`: that is how a renderer finds the copy
 * for the image or link it is drawing.
 */
export interface ReplyFile extends DisplayAttachment {
  path: string
}

/** `file:///x` and `sandbox:/x` as the plain path they mean. Anything else as it is. */
export function plainPathHref(href: string): string {
  return href.replace(/^(?:file:\/\/(?:localhost)?|sandbox:)(?=\/)/i, "")
}

/** The path a Markdown address names on the agent's machine, or null for an address of anything else: the web, a chat, a heading. */
export function localPathFromHref(href: string | null | undefined): string | null {
  const path = plainPathHref(href?.trim() ?? "").replace(/#.*$/s, "")
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//") || /^\/(?:api|chat)\//.test(path)) return null
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

const MEDIA_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "mp4", "m4v", "mov", "webm", "ogv"])
const DOCUMENT_EXTENSIONS = new Set(["pdf", "svg", "csv", "tsv", "zip", "gz", "tgz", "docx", "xlsx", "pptx", "mp3", "m4a", "wav"])

/**
 * What kind of thing to hand over a path is, by its extension. Null for
 * everything else, source files above all: a link to one opens it in the
 * editor.
 */
export function replyFileType(path: string): "media" | "document" | null {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""
  if (MEDIA_EXTENSIONS.has(extension)) return "media"
  return DOCUMENT_EXTENSIONS.has(extension) ? "document" : null
}
