/**
 * Files a chat's transcript points at: a project file its viewer opens, and
 * the media its tool results hold. Served here over HTTP to this machine's
 * own pages (server.ts), and read over the peer socket for the main machine,
 * which shows a chat that runs here and serves the bytes to its own pages
 * (`peer.readFile`, `peer.readMedia`; peer-relay.ts on main). One path check
 * for both, so the socket reaches no file the route would refuse.
 */

import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { PeerFileResult } from "../shared/protocol"
import { servedFileHeaders } from "../shared/served-files"
import type { EventStore } from "./event-store"
import { inferProjectFileContentType } from "./uploads"

/** The file viewer's text preview limit (`TEXT_PREVIEW_LIMIT_BYTES`). A bigger file opens on its own machine. */
export const PEER_FILE_MAX_BYTES = 1024 * 1024
/** A picture or a short clip. Base64 makes it a third bigger, still under the main machine's frame cap. */
export const PEER_MEDIA_MAX_BYTES = 10 * 1024 * 1024

export class PeerFileError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 413) {
    super(message)
    this.name = "PeerFileError"
  }
}

/**
 * A path inside a project, or a refusal. Checked on the path as written and
 * again on the real paths: a symlink in a cloned repo can point anywhere on
 * the machine, and this answers for the project only. Both sides are
 * resolved, so a project that is itself reached through a link (/tmp on
 * macOS) still matches.
 */
export async function resolveProjectFile(projectRoot: string, rawPath: string) {
  const relativePath = path.posix.normalize(rawPath.replaceAll("\\", "/"))
  if (!relativePath || relativePath === "." || relativePath.startsWith("../") || relativePath.includes("/../") || path.posix.isAbsolute(relativePath)) {
    throw new PeerFileError("Invalid project file path", 400)
  }
  const requestedPath = path.resolve(projectRoot, relativePath)
  const requestedRoot = path.resolve(projectRoot)
  if (requestedPath !== requestedRoot && !requestedPath.startsWith(`${requestedRoot}${path.sep}`)) {
    throw new PeerFileError("Invalid project file path", 400)
  }
  let filePath: string
  try {
    const root = await realpath(requestedRoot)
    filePath = await realpath(requestedPath)
    if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
      throw new PeerFileError("Invalid project file path", 400)
    }
    if (!(await stat(filePath)).isFile()) throw new PeerFileError("File not found", 404)
  } catch (error) {
    if (error instanceof PeerFileError) throw error
    throw new PeerFileError("File not found", 404)
  }
  return { filePath, relativePath }
}

/**
 * How a transcript media file is served: pictures, video and PDFs inline,
 * anything else as a sandboxed download. The client's copy of the inline
 * list is `TRANSCRIPT_MEDIA_INLINE` in src/client/components/viewer/attachmentActions.ts.
 * PDFs are not sandboxed, because Chrome's PDF viewer won't load in a
 * sandboxed document; a PDF's own script runs in the viewer's engine.
 */
export function transcriptMediaHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType || "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    ...(!/^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm|quicktime|ogg)|application\/pdf)$/.test(contentType)
      ? { "Content-Disposition": "attachment", "Content-Security-Policy": "sandbox; default-src 'none'" } : {}),
  }
}

async function readCapped(filePath: string, contentType: string, max: number): Promise<PeerFileResult> {
  const file = Bun.file(filePath)
  if (file.size > max) throw new PeerFileError(`The file is over ${Math.round(max / 1024 / 1024)} MiB. Open it on its own machine.`, 413)
  const bytes = new Uint8Array(await file.arrayBuffer())
  return { contentType, size: bytes.byteLength, base64: Buffer.from(bytes).toString("base64") }
}

/** `peer.readFile`: a file of one of this machine's projects. */
export async function readPeerFile(store: Pick<EventStore, "getProject">, projectId: string, rawPath: string): Promise<PeerFileResult> {
  const project = store.getProject(projectId)
  if (!project) throw new PeerFileError("Project not found", 404)
  const { filePath, relativePath } = await resolveProjectFile(project.localPath, rawPath)
  return readCapped(filePath, inferProjectFileContentType(relativePath, Bun.file(filePath).type), PEER_FILE_MAX_BYTES)
}

/** `peer.readMedia`: one of a chat's transcript media files, by the name in its URL. */
export async function readPeerMedia(store: Pick<EventStore, "resolveTranscriptMediaPath">, chatId: string, name: string): Promise<PeerFileResult> {
  const filePath = store.resolveTranscriptMediaPath(`/api/chats/${encodeURIComponent(chatId)}/media/${encodeURIComponent(name)}`)
  if (!filePath) throw new PeerFileError("Media not found", 404)
  try {
    if (!(await stat(filePath)).isFile()) throw new Error("not a file")
  } catch {
    throw new PeerFileError("Media not found", 404)
  }
  return readCapped(filePath, Bun.file(filePath).type, PEER_MEDIA_MAX_BYTES)
}

/**
 * The main machine's answer to its own page, from bytes another machine
 * sent. Its headers are this machine's, from the type alone: none of the
 * other machine's are passed on.
 */
export function peerFileResponse(result: PeerFileResult, kind: "file" | "media") {
  // The type is the other machine's word, so only a plain one is taken.
  const contentType = /^[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/i.test(result.contentType) ? result.contentType : "application/octet-stream"
  const headers = kind === "media" ? transcriptMediaHeaders(contentType) : servedFileHeaders(contentType)
  return new Response(Buffer.from(result.base64, "base64"), {
    headers: { ...headers, "Cache-Control": "no-store" },
  })
}
