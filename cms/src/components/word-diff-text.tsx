import { wordDiff } from '../lib/word-diff.ts'

type WordDiffTextProps = {
  oldText: string
  newText: string
  /** `old` shows what the new text removes; `new` shows what it adds. Both sides show the shared words. */
  side: 'old' | 'new'
}

/** One side of a word-level diff: removed words are struck through on the old side, added words underlined on the new. */
export function WordDiffText({ oldText, newText, side }: WordDiffTextProps) {
  return (
    <>
      {wordDiff(oldText, newText).map((segment, index) => {
        if (segment.kind === 'same') return <span key={index}>{segment.text}</span>
        if (side === 'old' && segment.kind === 'removed') return <del key={index} className="diff-removed">{segment.text}</del>
        if (side === 'new' && segment.kind === 'added') return <ins key={index} className="diff-added">{segment.text}</ins>
        return null
      })}
    </>
  )
}
