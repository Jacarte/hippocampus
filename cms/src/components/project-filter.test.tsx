import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { ProjectFilter } from './project-filter.tsx'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listProjects: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const PROJECTS = [
  { hash: 'hash-hippo', name: 'hippocampus', source: 'alias' as const, count: 1234, project_id: null },
  { hash: 'hash-unk', name: 'unknown 9f8e7d6c', source: 'unknown' as const, count: 7, project_id: null },
]

function renderFilter(value = '', onChange = vi.fn()) {
  render(<ProjectFilter value={value} onChange={onChange} />)
  return { onChange }
}

describe('ProjectFilter', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listProjects).mockReset()
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
  })

  it('offers every project as name (count), with all projects when empty', async () => {
    const { container } = render(<ProjectFilter value="" onChange={vi.fn()} />)

    expect(screen.getByLabelText('Project')).toHaveAttribute('placeholder', 'All projects')
    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('datalist option')).map((option) => option.getAttribute('value'))
      expect(options).toEqual(['hippocampus (1,234)', 'hash-unk (7)'])
    })
  })

  it('reloads the project list when the filter is opened, so a rename shows up', async () => {
    vi.mocked(adminApi.listProjects)
      .mockResolvedValueOnce(PROJECTS)
      .mockResolvedValueOnce([{ hash: 'hash-hippo', name: 'hippo-renamed', source: 'alias' as const, count: 1234, project_id: null }])
    const { container } = render(<ProjectFilter value="" onChange={vi.fn()} />)
    await waitFor(() => expect(container.querySelectorAll('datalist option')).toHaveLength(2))

    fireEvent.focus(screen.getByLabelText('Project'))

    await waitFor(() => {
      const options = Array.from(container.querySelectorAll('datalist option')).map((option) => option.getAttribute('value'))
      expect(options).toEqual(['hippo-renamed (1,234)'])
    })
    expect(adminApi.listProjects).toHaveBeenCalledTimes(2)
  })

  it('reports the hash of the project chosen by its name', async () => {
    const { onChange } = renderFilter()
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(screen.getByLabelText('Project'))
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'hippocampus (1,234)' } })

    expect(onChange).toHaveBeenLastCalledWith('hash-hippo')
  })

  it('does not report a half-typed name until it matches a project', async () => {
    const { onChange } = renderFilter()
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'hippo' } })

    expect(onChange).not.toHaveBeenCalled()
  })

  it('reports all projects when the text is cleared', async () => {
    const { onChange } = renderFilter('hash-hippo')
    await waitFor(() => expect(adminApi.listProjects).toHaveBeenCalled())

    fireEvent.focus(screen.getByLabelText('Project'))
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: '' } })

    expect(onChange).toHaveBeenLastCalledWith('')
  })

  it('shows the selected project by name, and the short hash when the list does not know it', async () => {
    const { rerender } = render(<ProjectFilter value="hash-hippo" onChange={vi.fn()} />)
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue('hippocampus (1,234)'))

    rerender(<ProjectFilter value="hash-missing-value" onChange={vi.fn()} />)
    expect(screen.getByLabelText('Project')).toHaveValue('hash-mis')
  })
})
