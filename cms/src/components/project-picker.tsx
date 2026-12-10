import { useId, useState } from 'react'
import { useProjectList } from '../lib/project-list.ts'
import type { ProjectSummary } from '../lib/api/types.ts'
import { projectOptionLabel, shortProjectHash } from '../lib/project.ts'

/** Value reported for the Global entry: the scope `<user>:global`, not a project. Hashes are hex, so it cannot collide. */
export const GLOBAL_PICK = 'global'

const GLOBAL_LABEL = 'Global (no project)'

type ProjectPickerProps = {
  label: string
  /** The chosen project hash, `GLOBAL_PICK`, or '' when nothing is chosen yet. */
  value: string
  /** Reports the chosen hash and its project. Typed text that matches no option reports '' and null. */
  onChange: (value: string, project: ProjectSummary | null) => void
  /** Adds a Global entry (no project). Off by default: a choice must name a project. */
  includeGlobal?: boolean
  /** Project hash left out of the options, for example a merge's source when picking the target. */
  excludeHash?: string
}

/**
 * Required project choice, searchable by typing. The options are `name (count)` from the same list
 * the project filter uses; there is no "All" entry. The choice is made only by picking an option:
 * text that matches nothing leaves the picker with no choice, and the hint says so.
 */
export function ProjectPicker({ label, value, onChange, includeGlobal = false, excludeHash }: ProjectPickerProps) {
  const { projects, reload } = useProjectList()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const listId = useId()
  const options = projects.filter((project) => project.hash !== excludeHash)

  const selectedText = selectedLabel(value, options, includeGlobal)

  const handleChange = (nextText: string) => {
    setText(nextText)
    if (includeGlobal && nextText === GLOBAL_LABEL) {
      onChange(GLOBAL_PICK, null)
      return
    }
    const match = options.find((project) => projectOptionLabel(project) === nextText)
    if (match) onChange(match.hash, match)
    else onChange('', null)
  }

  const showHint = editing && text.trim() !== '' && value === ''

  return (
    <div className="project-picker">
      <label className="field-stack">
        <span className="field-label">{label}</span>
        <input
          type="text"
          className="control-input"
          placeholder="Choose a project"
          value={editing ? text : selectedText}
          onFocus={() => {
            setEditing(true)
            setText(selectedText)
            reload()
          }}
          onBlur={() => setEditing(false)}
          onChange={(event) => handleChange(event.target.value)}
          list={listId}
          autoComplete="off"
          aria-invalid={showHint}
        />
      </label>
      {showHint && <p className="helper-text">Pick a project from the list.</p>}
      <datalist id={listId}>
        {includeGlobal && <option value={GLOBAL_LABEL} />}
        {options.map((project) => (
          <option key={project.hash} value={projectOptionLabel(project)} title={project.hash} />
        ))}
      </datalist>
    </div>
  )
}

/** The text a chosen value shows: the option's label, the Global label, or the short hash when the list has no match yet. */
function selectedLabel(value: string, options: ProjectSummary[], includeGlobal: boolean): string {
  if (value === '') return ''
  if (value === GLOBAL_PICK) return includeGlobal ? GLOBAL_LABEL : ''
  const project = options.find((candidate) => candidate.hash === value)
  return project ? projectOptionLabel(project) : shortProjectHash(value)
}
