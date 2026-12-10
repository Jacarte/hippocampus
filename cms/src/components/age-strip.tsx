import type { CSSProperties } from 'react'
import { describeDecay, type DecayDisplay } from '../lib/decay.ts'

type AgeStripProps = {
  decay: DecayDisplay
}

/**
 * Thin per-row stratigraphic bar. Colour runs from warm ochre (fresh, recency 1) to cool grey-green
 * (compacted, recency 0). A passed TTL hatches the bar. The text equivalent is the title and
 * accessible name, so the state never rests on colour alone.
 */
export function AgeStrip({ decay }: AgeStripProps) {
  const label = describeDecay(decay)
  const recency = Math.min(1, Math.max(0, decay.recency))
  const style = { '--strata-age': recency } as CSSProperties

  return (
    <span
      className={`age-strip${decay.ttlExpired ? ' is-expired' : ''}`}
      style={style}
      role="img"
      aria-label={label}
      title={label}
    />
  )
}
