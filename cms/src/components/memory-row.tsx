import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AgeStrip } from './age-strip.tsx'
import { SessionTag } from './session-tag.tsx'
import { VisitStatusTag } from './visit-status-tag.tsx'
import { computeDecayDisplay } from '../lib/decay.ts'
import { formatDate, scopeLabel, shortMemoryId } from '../lib/format.ts'
import type { AdminMemorySummary, PinDecision, PinState } from '../lib/api/types.ts'
import { anchorOf, memoryTypeOf } from '../lib/memory-metadata.ts'
import { readPinState } from '../lib/pin.ts'
import { projectChipOf, scopeIdWithoutProject } from '../lib/project.ts'
import { isTextOverflowing, showToggle } from '../lib/text-clamp.ts'

/** Anchor locators longer than this are cut in the chip; the full locator stays in its title. */
const ANCHOR_LABEL_LENGTH = 30

type MemoryRowProps = {
  memory: AdminMemorySummary
  /** Omit both to render the row without a selection checkbox. */
  selected?: boolean
  onSelectedChange?: (memoryId: string, selected: boolean) => void
  /** Replaces the read-only type tag, for example the worklist's type select. */
  typeControl?: ReactNode
  /** Extra meta-line tags, for example the overview or the injection status. */
  badges?: ReactNode
  /** Pin controls for the row's pin state. Omit to render the row without them. */
  pin?: {
    busy: boolean
    onDecision: (decision: PinDecision) => void
  }
  /** Filters the list by the row's session when the memory has one; omit for a plain session label. */
  onSessionFilter?: (runId: string) => void
  actions: ReactNode
}

/**
 * One memory in a list: selection, meta line, real text (clamped with an in-place expand), row
 * actions and the age strip. The Library and the Worklist both render rows through this component.
 */
export function MemoryRow({
  memory,
  selected,
  onSelectedChange,
  typeControl,
  badges,
  pin,
  onSessionFilter,
  actions,
}: MemoryRowProps) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const textRef = useRef<HTMLParagraphElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)

  const type = memoryTypeOf(memory.metadata)
  const project = projectChipOf(memory)
  const anchor = anchorOf(memory.metadata)
  const pinState = readPinState(memory.metadata)
  const shortId = shortMemoryId(memory.memory_id)
  const decay = computeDecayDisplay(memory.freshness, type)
  const hasSelection = onSelectedChange !== undefined

  // Measure the clamp before paint so the toggle never appears after a layout jump. Only the
  // clamped text is measured: expanded text has no hidden lines, so the last collapsed result stays.
  useLayoutEffect(() => {
    const element = textRef.current
    if (!element || expanded) return

    const measure = () => setOverflowing(isTextOverflowing(element))
    measure()

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [expanded, memory.content])

  const toggleExpanded = () => {
    setExpanded((value) => !value)
    toggleRef.current?.focus()
  }

  return (
    <li
      className={`memory-row${hasSelection ? '' : ' memory-row--no-select'}${pinState === true ? ' is-pinned' : ''}${selected ? ' is-selected' : ''}${expanded ? ' is-expanded' : ''}`}
    >
      {hasSelection && (
        <label className="memory-row-select">
          <input
            type="checkbox"
            aria-label={`Select memory ${shortId}`}
            checked={selected ?? false}
            onChange={(event) => onSelectedChange(memory.memory_id, event.target.checked)}
          />
        </label>
      )}

      <div className="memory-row-body">
        <div className="memory-row-meta">
          <span className="scope-tag">{scopeLabel(memory.scope, scopeIdWithoutProject(memory.scope_id))}</span>
          {project && (
            <span className={`scope-tag project-tag${project.muted ? ' is-muted' : ''}`} title={project.title}>
              {project.label}
            </span>
          )}
          {typeControl ?? (type && <span className="scope-tag">{type}</span>)}
          {pinState === true && <span className="scope-tag pin-tag">pinned</span>}
          {pinState === 'pending' && <span className="scope-tag pin-tag is-pending">pending</span>}
          {memory.run_id && <SessionTag runId={memory.run_id} onFilter={onSessionFilter} />}
          {badges}
          {anchor && (
            <span className="scope-tag anchor-tag" title={`${anchor.type}: ${anchor.locator}`}>
              {anchor.type}: {anchor.locator.length > ANCHOR_LABEL_LENGTH ? `${anchor.locator.slice(0, ANCHOR_LABEL_LENGTH)}…` : anchor.locator}
            </span>
          )}
          <span className="memory-row-created">Created: {formatDate(memory.freshness?.created_at ?? null)}</span>
          <VisitStatusTag freshness={memory.freshness} popularity={memory.popularity} />
          <span className="memory-row-id mono" title={memory.memory_id}>
            {shortId}
          </span>
        </div>

        <p ref={textRef} dir="auto" className={`memory-row-text${expanded ? '' : ' is-clamped'}`}>
          {memory.content}
        </p>

        <div className="memory-row-actions">
          {showToggle(overflowing, expanded) && (
            <button
              ref={toggleRef}
              type="button"
              className="button-text"
              aria-expanded={expanded}
              onClick={toggleExpanded}
            >
              {expanded ? 'Show less' : 'Show more'}
            </button>
          )}
          {pin && <PinControls pinState={pinState} busy={pin.busy} onDecision={pin.onDecision} />}
          {actions}
        </div>
      </div>

      <AgeStrip decay={decay} />
    </li>
  )
}

type PinControlsProps = {
  pinState: PinState | null
  busy: boolean
  onDecision: (decision: PinDecision) => void
}

/** Pin action for the row: Pin when unpinned, Unpin when pinned, Approve pin and Reject pin when pending. */
function PinControls({ pinState, busy, onDecision }: PinControlsProps) {
  if (pinState === 'pending') {
    return (
      <>
        <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision('approve')}>
          Approve pin
        </button>
        <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision('reject')}>
          Reject pin
        </button>
      </>
    )
  }
  if (pinState === true) {
    return (
      <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision('unpin')}>
        Unpin
      </button>
    )
  }
  return (
    <button type="button" className="button-ghost is-compact" disabled={busy} onClick={() => onDecision('approve')}>
      Pin
    </button>
  )
}
