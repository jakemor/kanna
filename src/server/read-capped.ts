/**
 * A body read up to a limit, counting the bytes as they arrive:
 * `Content-Length` is the sender's word, and a chunked body has none. Shared
 * by both ends of delegation: the worker caps what main sends it
 * (`peer-handler.ts`), and main caps what comes back (`peer-client.ts`), since
 * a worker is the less trusted side and could answer without end.
 *
 * Null when the body is over the limit; the rest is not read.
 */
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
