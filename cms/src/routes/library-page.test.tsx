import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { Link, MemoryRouter, useLocation } from 'react-router-dom'

import { LibraryPage } from './library-page.tsx'
import { ScopeProvider } from '../lib/scope-context.tsx'
import type { ProjectSummary } from '../lib/api/types.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    getEntityCoverage: vi.fn(() => Promise.resolve({ memories_total: 0, memories_with_entities: 0 })),
    getMemoryEntities: vi.fn(() => Promise.resolve({ memory_id: '', entities: [] })),
    listMemories: vi.fn(),
    listScopes: vi.fn(),
    listProjects: vi.fn(),
    getCreatedRange: vi.fn(),
    deleteEmptyMemories: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const HIPPO_HASH = 'a3f9c1d2e4b5a6f7c8d9e0f1'
const OLD_HASH = '0123456789ab'

const PROJECTS: ProjectSummary[] = [
  { hash: HIPPO_HASH, name: 'hippocampus', source: 'derived', count: 300, project_id: 'git:github.com/acme/hippocampus' },
  { hash: OLD_HASH, name: 'hippo-old', source: 'legacy', count: 40, project_id: null },
]

const EMPTY_PAGE = { items: [], page: 1, page_size: 20, total_items: 0, total_pages: 0 }

/** Shows the current URL so a test can read the search string the page wrote. */
function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

function renderLibrary(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ScopeProvider>
        <LibraryPage />
      </ScopeProvider>
      <LocationProbe />
    </MemoryRouter>,
  )
}

function currentLocation(): string {
  return screen.getByTestId('location').textContent ?? ''
}

/** Opens the Project combobox and types the option label, as a user does. */
function chooseProject(label: string) {
  const input = screen.getByLabelText('Project')
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: label } })
}

/** Types both days in the Created pickers and applies them, as a user does. */
function chooseCreatedDays(from: string, to: string) {
  fireEvent.change(screen.getByLabelText('Created from'), { target: { value: from } })
  fireEvent.change(screen.getByLabelText('Created to'), { target: { value: to } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }))
}

describe('LibraryPage project filter', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listMemories).mockResolvedValue(EMPTY_PAGE)
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.getCreatedRange).mockResolvedValue({ earliest: null, latest: null })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('applies ?project=<hash> to the list and shows the project name in the combobox', async () => {
    renderLibrary(`/library?project=${HIPPO_HASH}`)

    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue('hippocampus (300)'))
    await waitFor(() =>
      expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ project: HIPPO_HASH, page: 1 })),
    )
  })

  it('keeps working without the parameter and lists every project', async () => {
    renderLibrary('/library')

    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())
    expect(screen.getByLabelText('Project')).toHaveValue('')
    expect(vi.mocked(adminApi.listMemories).mock.calls.every(([filters]) => !('project' in filters))).toBe(true)
  })

  it.each([
    ['too short', 'a3f9c1d2e4b'],
    ['too long', `${HIPPO_HASH}a`],
    ['uppercase hex', HIPPO_HASH.toUpperCase()],
    ['not hex', 'zzzzzzzzzzzz'],
    ['empty', ''],
  ])('ignores a %s project parameter', async (_label, value) => {
    renderLibrary(`/library?project=${value}`)

    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())
    expect(vi.mocked(adminApi.listMemories).mock.calls.every(([filters]) => !('project' in filters))).toBe(true)
    expect(screen.getByLabelText('Project')).toHaveValue('')
  })

  it('writes the chosen project into the URL with replace, and clears it on Clear filters', async () => {
    renderLibrary('/library')
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())

    chooseProject('hippo-old (40)')

    await waitFor(() => expect(currentLocation()).toBe(`/library?project=${OLD_HASH}`))
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ project: OLD_HASH })))

    fireEvent.blur(screen.getByLabelText('Project'))
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    await waitFor(() => expect(currentLocation()).toBe('/library'))
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue(''))
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ project: expect.anything() }))
  })

  it('clears the search text and the project together on Clear filters', async () => {
    renderLibrary(`/library?query=pnpm&project=${HIPPO_HASH}`)
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalledWith(expect.objectContaining({ query: 'pnpm', project: HIPPO_HASH })))

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    await waitFor(() => expect(currentLocation()).toBe('/library'))
  })

  it('keeps the project in the URL when the search text changes', async () => {
    renderLibrary(`/library?project=${HIPPO_HASH}`)
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())

    fireEvent.change(screen.getByPlaceholderText('Search memories…'), { target: { value: 'pnpm' } })

    await waitFor(() => expect(currentLocation()).toBe(`/library?project=${HIPPO_HASH}&query=pnpm`))
  })

  it('follows the URL when the project parameter changes by navigation', async () => {
    render(
      <MemoryRouter initialEntries={[`/library?project=${HIPPO_HASH}`]}>
        <ScopeProvider>
          <Link to={`/library?project=${OLD_HASH}`}>Go to old project</Link>
          <Link to="/library">Go to all projects</Link>
          <LibraryPage />
        </ScopeProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue('hippocampus (300)'))

    fireEvent.click(screen.getByRole('link', { name: 'Go to old project' }))
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue('hippo-old (40)'))
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ project: OLD_HASH, page: 1 })))

    fireEvent.click(screen.getByRole('link', { name: 'Go to all projects' }))
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue(''))
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ project: expect.anything() }))
  })

  it('shows the Project filter inside the Filters region', async () => {
    renderLibrary(`/library?project=${HIPPO_HASH}`)
    const filters = screen.getByRole('region', { name: 'Filters' })
    await waitFor(() => expect(within(filters).getByLabelText('Project')).toHaveValue('hippocampus (300)'))
  })
})

describe('LibraryPage created window', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listMemories).mockResolvedValue(EMPTY_PAGE)
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.getCreatedRange).mockResolvedValue({ earliest: null, latest: null })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('reads ?from and ?to on load and lists the memories created inside them', async () => {
    renderLibrary('/library?from=2026-12-01&to=2026-12-10')

    expect(await screen.findByText('Created 1 Dec – 10 Dec 2026')).toBeInTheDocument()
    expect(screen.getByLabelText('Created from')).toHaveValue('2026-12-01')
    expect(screen.getByLabelText('Created to')).toHaveValue('2026-12-10')
    await waitFor(() =>
      expect(adminApi.listMemories).toHaveBeenLastCalledWith(
        expect.objectContaining({ createdFrom: '2026-12-01', createdTo: '2026-12-10', page: 1 }),
      ),
    )
  })

  it.each([
    ['an invalid day', '?from=2026-02-30&to=2026-12-10', { createdFrom: undefined, createdTo: '2026-12-10' }],
    ['an inverted pair', '?from=2026-12-10&to=2026-12-01', { createdFrom: undefined, createdTo: undefined }],
  ])('ignores %s in the URL', async (_label, search, expected) => {
    renderLibrary(`/library${search}`)

    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())
    const filters = vi.mocked(adminApi.listMemories).mock.calls[0]?.[0] ?? {}
    expect(filters.createdFrom).toBe(expected.createdFrom)
    expect(filters.createdTo).toBe(expected.createdTo)
  })

  it('writes the applied window into the URL with replace, keeping the other parameters', async () => {
    renderLibrary(`/library?project=${HIPPO_HASH}`)
    await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue('hippocampus (300)'))

    chooseCreatedDays('2026-12-01', '2026-12-10')

    await waitFor(() => expect(currentLocation()).toBe(`/library?project=${HIPPO_HASH}&from=2026-12-01&to=2026-12-10`))
    await waitFor(() =>
      expect(adminApi.listMemories).toHaveBeenLastCalledWith(
        expect.objectContaining({ project: HIPPO_HASH, createdFrom: '2026-12-01', createdTo: '2026-12-10', page: 1 }),
      ),
    )
  })

  it('removes both dates from the URL and the list on Clear filters', async () => {
    renderLibrary('/library?from=2026-12-01&to=2026-12-10&query=pnpm')
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalledWith(expect.objectContaining({ createdFrom: '2026-12-01' })))

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    await waitFor(() => expect(currentLocation()).toBe('/library'))
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ createdFrom: expect.anything() }))
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ createdTo: expect.anything() }))
  })
})

describe('LibraryPage visited filter', () => {
  const PAGED_RESPONSE = { items: [], page: 1, page_size: 20, total_items: 60, total_pages: 3 }

  beforeEach(() => {
    vi.mocked(adminApi.listMemories).mockResolvedValue(EMPTY_PAGE)
    vi.mocked(adminApi.listScopes).mockResolvedValue({ users: [], agents: [], runs: [], projects: [] })
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.getCreatedRange).mockResolvedValue({ earliest: null, latest: null })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('reads ?visited on load and lists only the memories it selects', async () => {
    renderLibrary('/library?visited=never')

    await waitFor(() => expect(screen.getByLabelText('Visited')).toHaveValue('never'))
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ visited: 'never', page: 1 })))
  })

  it.each([
    ['an unknown value', '?visited=both'],
    ['a different case', '?visited=Visited'],
    ['an empty value', '?visited='],
  ])('ignores %s in the URL and lists both', async (_label, search) => {
    renderLibrary(`/library${search}`)

    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())
    expect(screen.getByLabelText('Visited')).toHaveValue('')
    expect(vi.mocked(adminApi.listMemories).mock.calls.every(([filters]) => !('visited' in filters))).toBe(true)
  })

  it('writes the chosen visit state into the URL, and removes it again for Both', async () => {
    renderLibrary('/library?query=pnpm')
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText('Visited'), { target: { value: 'visited' } })

    await waitFor(() => expect(currentLocation()).toBe('/library?query=pnpm&visited=visited'))
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ visited: 'visited', query: 'pnpm' })))

    fireEvent.change(screen.getByLabelText('Visited'), { target: { value: '' } })

    await waitFor(() => expect(currentLocation()).toBe('/library?query=pnpm'))
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ visited: expect.anything() }))
  })

  it('removes the visit state from the URL and the list on Clear filters', async () => {
    renderLibrary('/library?visited=never&query=pnpm')
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenCalledWith(expect.objectContaining({ visited: 'never', query: 'pnpm' })))

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    await waitFor(() => expect(currentLocation()).toBe('/library'))
    expect(screen.getByLabelText('Visited')).toHaveValue('')
    expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.not.objectContaining({ visited: expect.anything() }))
  })

  it('combines with the project, created window and search filters', async () => {
    renderLibrary(`/library?visited=visited&project=${HIPPO_HASH}&from=2026-12-01&to=2026-12-10&query=pnpm`)

    await waitFor(() =>
      expect(adminApi.listMemories).toHaveBeenLastCalledWith(
        expect.objectContaining({
          visited: 'visited',
          project: HIPPO_HASH,
          createdFrom: '2026-12-01',
          createdTo: '2026-12-10',
          query: 'pnpm',
          page: 1,
        }),
      ),
    )

    fireEvent.change(screen.getByLabelText('Visited'), { target: { value: 'never' } })

    await waitFor(() =>
      expect(currentLocation()).toBe(`/library?visited=never&project=${HIPPO_HASH}&from=2026-12-01&to=2026-12-10&query=pnpm`),
    )
  })

  it('returns to page 1 when the visit state changes on a later page', async () => {
    vi.mocked(adminApi.listMemories).mockResolvedValue(PAGED_RESPONSE)
    renderLibrary('/library?visited=visited')

    fireEvent.click(await screen.findByRole('button', { name: 'Next' }))
    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ visited: 'visited', page: 2 })))

    fireEvent.change(screen.getByLabelText('Visited'), { target: { value: 'never' } })

    await waitFor(() => expect(adminApi.listMemories).toHaveBeenLastCalledWith(expect.objectContaining({ visited: 'never', page: 1 })))
  })
})
