/** One run of a word-level diff: `same` text is in both sides, `added` only in the new text, `removed` only in the old. */
export type DiffSegment = {
  kind: 'same' | 'added' | 'removed'
  text: string
}

/** Splits text into words and the whitespace between them, so joining the tokens restores the text. */
function tokenize(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? []
}

/**
 * Word-level diff of `oldText` against `newText` (longest common subsequence over tokens). Adjacent
 * runs of one kind are merged. Whitespace tokens take part, so spacing differences show as changes.
 */
export function wordDiff(oldText: string, newText: string): DiffSegment[] {
  const oldTokens = tokenize(oldText)
  const newTokens = tokenize(newText)
  const rows = oldTokens.length + 1
  const cols = newTokens.length + 1

  // lengths[i][j] is the LCS length of oldTokens[i..] and newTokens[j..].
  const lengths: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0))
  for (let i = oldTokens.length - 1; i >= 0; i--) {
    for (let j = newTokens.length - 1; j >= 0; j--) {
      const row = lengths[i]
      const below = lengths[i + 1]
      if (!row || !below) continue
      row[j] = oldTokens[i] === newTokens[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0)
    }
  }

  const segments: DiffSegment[] = []
  const push = (kind: DiffSegment['kind'], text: string) => {
    const last = segments[segments.length - 1]
    if (last && last.kind === kind) last.text += text
    else segments.push({ kind, text })
  }

  let i = 0
  let j = 0
  while (i < oldTokens.length && j < newTokens.length) {
    const oldToken = oldTokens[i] ?? ''
    const newToken = newTokens[j] ?? ''
    if (oldToken === newToken) {
      push('same', oldToken)
      i++
      j++
    } else if ((lengths[i + 1]?.[j] ?? 0) >= (lengths[i]?.[j + 1] ?? 0)) {
      push('removed', oldToken)
      i++
    } else {
      push('added', newToken)
      j++
    }
  }
  for (; i < oldTokens.length; i++) push('removed', oldTokens[i] ?? '')
  for (; j < newTokens.length; j++) push('added', newTokens[j] ?? '')

  return segments
}
