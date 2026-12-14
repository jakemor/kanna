/**
 * Folding a pushed chat snapshot into the one held: the client does it for
 * the screen (`foldChatSnapshot` in client/app/snapshotEquality.ts, which
 * adds identity-keeping on top), and the main machine's server does it for a
 * chat it watches on another machine (`peer-socket-pool.ts`). One copy, so
 * both read the server's incremental pushes the same way. No DOM or Bun here.
 */

import type { ChatSnapshot, TranscriptEntry } from "./types"

/** What an incremental push leaves the client holding: the held folds plus the new ones. */
function mergeTurnFolds(held: ChatSnapshot["turnFolds"], incoming: ChatSnapshot["turnFolds"]): ChatSnapshot["turnFolds"] {
  if (!incoming) return held
  if (!held) return incoming
  const { folds, ...running } = incoming
  return { ...running, folds: { ...held.folds, ...folds } }
}

/**
 * Fold an incremental chat snapshot into the one already held.
 *
 * The server sends only the entries past what this socket last received, so
 * the body has to be spliced back onto the window at its absolute index. A
 * snapshot that is not incremental replaces outright.
 *
 * Returns null when the incoming body cannot be placed contiguously — the
 * server's cursor should make that unreachable, but a caller that gets null
 * must not render a transcript with a hole in it.
 */
export function applyIncrementalChatSnapshot(
  current: Pick<ChatSnapshot, "messages" | "startIndex"> | null,
  incoming: ChatSnapshot | null
): ChatSnapshot | null {
  if (!incoming?.incremental) return incoming
  if (!current) return null

  const incomingEnd = incoming.startIndex + incoming.messages.length

  // A body that starts before the held window and reaches it: older entries
  // arriving from "load earlier". What it overlaps, it replaces.
  if (incoming.startIndex < current.startIndex) {
    if (incomingEnd < current.startIndex) return null
    const messages = [...incoming.messages, ...current.messages.slice(incomingEnd - current.startIndex)]
    return assembleFolded(current, incoming, messages, incoming.startIndex)
  }

  const offset = incoming.startIndex - current.startIndex
  if (offset > current.messages.length) return null

  const messages = current.messages.slice(0, offset)
  messages.push(...incoming.messages)
  return assembleFolded(current, incoming, messages, current.startIndex)
}

/**
 * The folded snapshot, keys in the order the server writes them. A folded
 * state and a fresh full snapshot then serialize the same, which is what the
 * router's staleness tests compare and what the local cache is keyed on.
 */
function assembleFolded(
  current: Pick<ChatSnapshot, "messages" | "startIndex"> & Partial<Pick<ChatSnapshot, "availableProviders" | "readAnchor" | "outline" | "turnFolds">>,
  incoming: ChatSnapshot,
  messages: TranscriptEntry[],
  startIndex: number,
): ChatSnapshot {
  const carried = carriedFields(current, incoming)
  const { runtime, queuedMessages, availableProviders, readAnchor, outline, turnFolds, incremental, messages: _m, startIndex: _s, ...rest } = incoming
  return {
    ...rest,
    runtime,
    queuedMessages,
    messages,
    startIndex,
    availableProviders: carried.availableProviders ?? availableProviders,
    readAnchor: carried.readAnchor ?? null,
    ...("outline" in carried ? { outline: carried.outline } : outline !== undefined ? { outline } : {}),
    ...(carried.turnFolds !== undefined ? { turnFolds: carried.turnFolds } : {}),
    incremental: false,
  }
}

/**
 * Fields an incremental body leaves out because they do not change mid-chat:
 * the server strips them to keep a streamed push to its new entries. The
 * held snapshot still has them, so they carry forward.
 */
function carriedFields(
  current: Pick<ChatSnapshot, "messages" | "startIndex"> & Partial<Pick<ChatSnapshot, "availableProviders" | "readAnchor" | "outline" | "turnFolds">>,
  incoming: ChatSnapshot,
): Partial<Pick<ChatSnapshot, "availableProviders" | "readAnchor" | "outline" | "turnFolds">> {
  return {
    availableProviders: incoming.availableProviders ?? current.availableProviders,
    readAnchor: incoming.readAnchor === undefined ? current.readAnchor ?? null : incoming.readAnchor,
    // Omitted means "same as before"; the server sends it only when a
    // prompt was added.
    ...(incoming.outline === undefined && current.outline !== undefined ? { outline: current.outline } : {}),
    // The folds an incremental push carries are the new ones: they are added
    // to those held, which never change. Absent, nothing changed.
    ...(mergeTurnFolds(current.turnFolds, incoming.turnFolds) ? { turnFolds: mergeTurnFolds(current.turnFolds, incoming.turnFolds) } : {}),
  }
}

/**
 * The fold without the client's identity-keeping: the snapshot as it stands
 * after `incoming`, or `current` when `incoming` cannot be placed.
 *
 * `base` is a window read from a cache. It seeds the first fold only;
 * `current` takes precedence the moment there is one.
 */
export function foldChatSnapshotData(
  current: ChatSnapshot | null,
  base: Pick<ChatSnapshot, "messages" | "startIndex"> | null,
  incoming: ChatSnapshot | null
): ChatSnapshot | null {
  const next = applyIncrementalChatSnapshot(current ?? base, incoming)
  if (next === null && incoming?.incremental) {
    // Unplaceable body — keep what is held rather than a transcript with a
    // hole; the next full push repairs it.
    return current
  }
  // The outline travels only when it changed; an incremental push without
  // one means "same as before".
  if (next && next.outline === undefined && current?.outline) {
    return { ...next, outline: current.outline }
  }
  return next
}
