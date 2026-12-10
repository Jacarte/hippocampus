import { useCallback, useEffect, useId, useState } from 'react'
import { adminApi } from '../lib/api/admin.ts'
import type { ProjectSummary } from '../lib/api/types.ts'
import { projectNameOf, projectOptionLabel, shortProjectHash } from '../lib/project.ts'

type ProjectFilterProps = {
  /** Selected project hash; empty string means all projects. */
  value: string
  onChange: (hash: string) => void
}

/**
 * Searchable project filter: type to narrow the list, pick `name (count)` from it. The list comes
 * from `GET /admin/projects` on mount and again each time the field is focused, so a rename or a
 * reset made elsewhere shows up when the user next opens the filter. Empty text means all projects;
 * the value is the hash.
 */
export function ProjectFilter({ value, onChange }: ProjectFilterProps) {
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const listId = useId()

  const loadProjects = useCallback(() => {
    adminApi
      .listProjects()
      .then((list) => setProjects(list))
      .catch(() => {
        // Without the list the filter still shows the selected hash; typing cannot match a name.
      })
  }, [])

  useEffect(() => {
    loadProjects()
  }, [loadProjects])

  const selected = projects.find((project) => project.hash === value)
  const selectedText = selected ? projectOptionLabel(selected) : value === '' ? '' : shortProjectHash(value)

  const handleChange = (nextText: string) => {
    setText(nextText)
    if (nextText === '') {
      onChange('')
      return
    }
    const match = projects.find((project) => projectOptionLabel(project) === nextText)
    if (match) onChange(match.hash)
  }

  return (
    <>
      <label className="filter-field">
        <span className="field-label">Project</span>
        <input
          type="text"
          className="control-input"
          placeholder="All projects"
          value={editing ? text : selectedText}
          onFocus={() => {
            setEditing(true)
            setText(selectedText)
            loadProjects()
          }}
          onBlur={() => setEditing(false)}
          onChange={(event) => handleChange(event.target.value)}
          list={listId}
          autoComplete="off"
        />
      </label>
      <datalist id={listId}>
        {projects.map((project) => (
          <option key={project.hash} value={projectOptionLabel(project)} title={project.hash}>
            {projectNameOf(project)}
          </option>
        ))}
      </datalist>
    </>
  )
}
