import { useEffect, useId, useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import {
  CREATED_PRESETS,
  NO_CREATED_WINDOW,
  formatCreatedSummary,
  isInvertedWindow,
  localDayOfTimestamp,
  presetWindow,
  type CreatedPreset,
  type CreatedWindow,
} from '../lib/created-range.ts'

type DateRangeFilterProps = {
  /** The window in effect (local calendar days); empty strings leave an end open. */
  from: string
  to: string
  /** Called once per applied window: Apply, a preset, or the chip's clear button. */
  onChange: (window: CreatedWindow) => void
}

const PRESET_LABELS: Record<CreatedPreset, string> = {
  today: 'Today',
  last7: 'Last 7 days',
  last30: 'Last 30 days',
  thisMonth: 'This month',
  allTime: 'All time',
}

/** The earliest and latest memory days, as local calendar days. Empty when unknown: the pickers are then unbounded. */
type DateBounds = { earliest: string; latest: string }

const NO_BOUNDS: DateBounds = { earliest: '', latest: '' }

/**
 * The Created control: From and To day pickers (native date inputs), quick presets, and a summary chip while a
 * window is applied. Picks stay in draft until Apply, except presets and the chip's clear, which apply at once.
 * An inverted pair disables Apply. The pickers are bounded by the corpus's date range when the server reports it.
 */
export function DateRangeFilter({ from, to, onChange }: DateRangeFilterProps) {
  const [draft, setDraft] = useState<CreatedWindow>({ from, to })
  // A window that changed outside this control (the URL, a clear elsewhere) replaces the draft during render.
  const [synced, setSynced] = useState<CreatedWindow>({ from, to })
  if (synced.from !== from || synced.to !== to) {
    setSynced({ from, to })
    setDraft({ from, to })
  }
  const [bounds, setBounds] = useState<DateBounds>(NO_BOUNDS)
  const messageId = useId()

  useEffect(() => {
    let cancelled = false
    async function loadBounds() {
      try {
        const range = await adminApi.getCreatedRange()
        if (cancelled) return
        setBounds({
          earliest: range.earliest ? localDayOfTimestamp(range.earliest) : '',
          latest: range.latest ? localDayOfTimestamp(range.latest) : '',
        })
      } catch {
        // The bounds only narrow the pickers; without them every day stays selectable and the server still checks.
      }
    }
    void loadBounds()
    return () => {
      cancelled = true
    }
  }, [])

  const applied = from !== '' || to !== ''
  const inverted = isInvertedWindow(draft)
  const changed = draft.from !== from || draft.to !== to

  const apply = () => onChange(draft)

  const choosePreset = (preset: CreatedPreset) => {
    const window = presetWindow(preset, new Date())
    setDraft(window)
    onChange(window)
  }

  const clear = () => {
    setDraft(NO_CREATED_WINDOW)
    onChange(NO_CREATED_WINDOW)
  }

  return (
    <fieldset className="created-filter">
      <legend className="visually-hidden">Created</legend>
      <div className="created-row">
        <label className="filter-field">
          <span className="field-label">Created from</span>
          <input
            type="date"
            className="control-input"
            value={draft.from}
            min={bounds.earliest || undefined}
            max={bounds.latest || undefined}
            aria-invalid={inverted || undefined}
            aria-describedby={inverted ? messageId : undefined}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
          />
        </label>
        <label className="filter-field">
          <span className="field-label">Created to</span>
          <input
            type="date"
            className="control-input"
            value={draft.to}
            min={bounds.earliest || undefined}
            max={bounds.latest || undefined}
            aria-invalid={inverted || undefined}
            aria-describedby={inverted ? messageId : undefined}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
        </label>
        <button type="button" className="button-ghost" disabled={inverted || !changed} onClick={apply}>
          Apply dates
        </button>
      </div>
      <div className="created-presets">
        <div className="date-chips" role="group" aria-label="Quick date ranges">
          {CREATED_PRESETS.map((preset) => (
            <button key={preset} type="button" className="date-chip" onClick={() => choosePreset(preset)}>
              {PRESET_LABELS[preset]}
            </button>
          ))}
        </div>
        {applied && (
          <p className="created-summary">
            <span className="created-chip">
              Created {formatCreatedSummary({ from, to })}
              <button type="button" className="created-chip-clear" aria-label="Clear created dates" onClick={clear}>
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            </span>
          </p>
        )}
      </div>
      {inverted && (
        <p className="status-text is-error" id={messageId} role="status">
          From is after To. Choose a From day on or before the To day.
        </p>
      )}
    </fieldset>
  )
}
