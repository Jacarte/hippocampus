import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { GLOBAL_PICK, ProjectPicker } from './project-picker.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listProjects: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const PROJECTS = [
  { hash: 'hash-hippo', name: 'hippocampus', source: 'derived' as const, count: 1234, project_id: 'git:github.com/acme/hippocampus' },
  { hash: 'hash-old', name: 'hippo-old', source: 'legacy' as const, count: 40, project_id: null },
]

describe('ProjectPicker', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listProjects).mockReset()
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
  })

  it('offers each project as name (count) and has no All option', async () => {
    const { container } = render(<ProjectPicker label="Target project" value="" onChange={vi.fn()} />)

    expect(screen.getByLabelText('Target project')).toHaveAttribute('placeholder', 'Choose a project')
    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('datalist option')).map((option) => option.getAttribute('value'))
      expect(options).toEqual(['hippocampus (1,234)', 'hippo-old (40)'])
    })
  })

  it('reports the hash and project of the option picked by its label', async () => {
    const onChange = vi.fn()
    render(<ProjectPicker label="Target project" value="" onChange={onChange} />)
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(screen.getByLabelText('Target project'))
    fireEvent.change(screen.getByLabelText('Target project'), { target: { value: 'hippocampus (1,234)' } })

    expect(onChange).toHaveBeenLastCalledWith('hash-hippo', expect.objectContaining({ hash: 'hash-hippo', project_id: 'git:github.com/acme/hippocampus' }))
  })

  it('reports no choice while the text matches nothing, and says so', async () => {
    const onChange = vi.fn()
    render(<ProjectPicker label="Target project" value="" onChange={onChange} />)
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(screen.getByLabelText('Target project'))
    fireEvent.change(screen.getByLabelText('Target project'), { target: { value: 'hippo' } })

    expect(onChange).toHaveBeenLastCalledWith('', null)
    expect(screen.getByText('Pick a project from the list.')).toBeInTheDocument()
  })

  it('leaves out the excluded project so it cannot be chosen', async () => {
    const { container } = render(<ProjectPicker label="Target project" value="" onChange={vi.fn()} excludeHash="hash-hippo" />)

    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('datalist option')).map((option) => option.getAttribute('value'))
      expect(options).toEqual(['hippo-old (40)'])
    })
  })

  it('adds a Global entry that reports the Global pick with no project', async () => {
    const onChange = vi.fn()
    render(<ProjectPicker label="Project" value="" onChange={onChange} includeGlobal />)
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(screen.getByLabelText('Project'))
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'Global (no project)' } })

    expect(onChange).toHaveBeenLastCalledWith(GLOBAL_PICK, null)
  })

  it('shows the chosen project by its label', async () => {
    render(<ProjectPicker label="Target project" value="hash-old" onChange={vi.fn()} />)

    await waitFor(() => expect(screen.getByLabelText('Target project')).toHaveValue('hippo-old (40)'))
  })
})
