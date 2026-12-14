import type { ViewerItem } from "../../stores/viewerStore"

/**
 * A local path as a path inside the project, or null when it's outside it.
 * The viewer reads files through the project's file route, which serves the
 * project's files and nothing else, so only these can open there.
 */
export function projectRelativePath(projectPath: string | null | undefined, localPath: string): string | null {
  if (!projectPath) return null
  const root = projectPath.replace(/\/+$/u, "")
  if (!localPath.startsWith(`${root}/`)) return null
  const relative = localPath.slice(root.length + 1)
  if (!relative || relative.split("/").includes("..")) return null
  return relative
}

// Files a link would hand to the default app (Numbers, Excel) that the viewer
// shows better in place, as a table.
const VIEWER_DEFAULT_EXTENSIONS = new Set([".csv", ".tsv"])

/**
 * Whether a link opened with `action` belongs in the viewer: what would go to
 * the editor, and the table files that would go to the default app.
 */
export function opensInViewer(localPath: string, action: string): boolean {
  if (action === "open_editor") return true
  if (action !== "open_default") return false
  const name = localPath.split("/").pop() ?? ""
  const dot = name.lastIndexOf(".")
  return dot > 0 && VIEWER_DEFAULT_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

/**
 * What a file link opens in a chat that runs on another machine
 * (`runtime.remote`). Its paths are that machine's, so no editor or app here
 * can open them: one in the chat's project there opens in the viewer, read
 * through the chat, and any other opens nothing (null).
 */
export function remoteFileViewerItem(
  remote: { projectId: string; localPath: string },
  chatId: string,
  target: { path: string; line?: number },
): ViewerItem | null {
  const path = projectRelativePath(remote.localPath, target.path)
  return path ? { kind: "file", projectId: remote.projectId, path, chatId, ...(target.line ? { line: target.line } : {}) } : null
}
