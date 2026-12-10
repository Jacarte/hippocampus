export type BatchFailure = {
  memoryId: string
  message: string
}

export type BatchResult = {
  succeeded: string[]
  failed: BatchFailure[]
}

function messageFor(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : 'Request failed'
}

/**
 * Runs `action` for each id, one at a time, so the server sees one request per memory. A failure
 * is recorded against its id and the loop continues; `onProgress` reports after every id.
 */
export async function runPerMemory(
  memoryIds: string[],
  action: (memoryId: string) => Promise<unknown>,
  onProgress?: (done: number, total: number) => void,
): Promise<BatchResult> {
  const result: BatchResult = { succeeded: [], failed: [] }

  for (const memoryId of memoryIds) {
    try {
      await action(memoryId)
      result.succeeded.push(memoryId)
    } catch (err) {
      result.failed.push({ memoryId, message: messageFor(err) })
    }
    onProgress?.(result.succeeded.length + result.failed.length, memoryIds.length)
  }

  return result
}
