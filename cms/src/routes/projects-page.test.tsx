import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router-dom'

import { ProjectsPage } from './projects-page.tsx'
import type { MergeManifest, ProjectDeletePreview, ProjectMergePreview, ProjectSummary } from '../lib/api/types.ts'
import { ApiError } from '../lib/api/client.ts'

vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listProjects: vi.fn(),
    setProjectAlias: vi.fn(),
    previewProjectMerge: vi.fn(),
    mergeProjects: vi.fn(),
    listMerges: vi.fn(),
    undoMerge: vi.fn(),
    startReworkRun: vi.fn(),
    previewProjectDelete: vi.fn(),
    deleteProject: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const TOKEN_KEY = 'hippocampus.adminToken'

const PROJECTS: ProjectSummary[] = [
  { hash: 'hash-hippo', name: 'hippocampus', source: 'derived', count: 300, project_id: 'git:github.com/acme/hippocampus' },
  { hash: 'hash-old', name: 'hippo-old', source: 'legacy', count: 40, project_id: null },
]

const PREVIEW: ProjectMergePreview = {
  source: { hash: 'hash-old', name: 'hippo-old', count: 40 },
  target: { hash: 'hash-hippo', name: 'hippocampus', project_id: 'git:github.com/acme/hippocampus', count: 300 },
  to_move: 38,
  exact_duplicates: 2,
  duplicates: [
    { keep_id: 'k1', drop_id: 'd1', text_preview: 'Uses pnpm for installs' },
    { keep_id: 'k2', drop_id: 'd2', text_preview: 'Uses pnpm for installs' },
  ],
  pinned_in_source: 1,
  will_set_project_id: 'git:github.com/acme/hippocampus',
}

const MERGES: MergeManifest[] = [
  {
    id: 'mf-1',
    kind: 'merge',
    created_at: '2026-12-10T10:00:00Z',
    source: { hash: 'hash-x', name: 'old-x' },
    target: { hash: 'hash-hippo', name: 'hippocampus' },
    moved: 5,
    deleted: 1,
    state: 'active',
  },
]

function renderPage() {
  return render(
    <MemoryRouter>
      <ProjectsPage />
    </MemoryRouter>,
  )
}

/** Opens a picker and types the option label, as a user does. */
function chooseOption(label: string, value: string) {
  const input = screen.getByLabelText(label)
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value } })
}

describe('ProjectsPage merge flow', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.listMerges).mockResolvedValue(MERGES)
    vi.mocked(adminApi.previewProjectMerge).mockResolvedValue(PREVIEW)
    vi.mocked(adminApi.mergeProjects).mockResolvedValue({ manifest_id: 'mf-2', moved: 38, deleted_duplicates: 2, kept_pins: 1 })
    vi.mocked(adminApi.undoMerge).mockRejectedValue(
      new ApiError('Request failed for /admin/merges/mf-1/undo', 409, {
        detail: {
          code: 'undo_conflict',
          message: '1 row(s) changed since this operation',
          conflicts: [{ id: 'd1-abcdef12', reason: 'changed_since_operation' }],
          retryable: false,
        },
      }),
    )
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('preselects the derived project as target and never offers the source as its own target', async () => {
    const { container } = renderPage()

    await waitFor(() => expect(screen.getByLabelText('Target project')).toHaveValue('hippocampus (300)'))
    expect(screen.getByText('Target preselected: the project named from its git remote.')).toBeInTheDocument()

    chooseOption('Source project', 'hippo-old (40)')

    const sourceOptions = Array.from(container.querySelectorAll('datalist')[0]?.querySelectorAll('option') ?? []).map((option) =>
      option.getAttribute('value'),
    )
    expect(sourceOptions).toEqual(['hippo-old (40)'])
    const targetOptions = Array.from(container.querySelectorAll('datalist')[1]?.querySelectorAll('option') ?? []).map((option) =>
      option.getAttribute('value'),
    )
    expect(targetOptions).toEqual(['hippocampus (300)'])
  })

  it('previews the counts and duplicates, then requires the target name typed before Merge sends', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    await waitFor(() => expect(screen.getByLabelText('Target project')).toHaveValue('hippocampus (300)'))
    chooseOption('Source project', 'hippo-old (40)')

    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))

    const preview = await screen.findByRole('region', { name: 'Merge preview' })
    expect(within(preview).getByText('38')).toBeInTheDocument()
    expect(adminApi.previewProjectMerge).toHaveBeenCalledWith({ source_hash: 'hash-old', target_hash: 'hash-hippo' })
    expect(screen.getByRole('list', { name: 'Exact duplicates' })).toHaveTextContent('Uses pnpm for installs')

    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))
    const dialog = screen.getByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: 'Merge projects' })
    const field = within(dialog).getByLabelText('Type hippocampus to confirm')
    expect(confirm).toBeDisabled()

    fireEvent.change(field, { target: { value: 'hippo' } })
    expect(confirm).toBeDisabled()

    fireEvent.change(field, { target: { value: 'hippocampus' } })
    fireEvent.click(confirm)

    await waitFor(() =>
      expect(screen.getByText('Merged hippo-old into hippocampus: moved 38, removed 2 exact duplicates, kept 1 pinned.')).toBeInTheDocument(),
    )
    expect(adminApi.mergeProjects).toHaveBeenCalledWith({ source_hash: 'hash-old', target_hash: 'hash-hippo', confirm_name: 'hippocampus' })
  })

  it('undoes a merge behind the token and says when the server refused it, listing the rows', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()

    const history = await screen.findByRole('list', { name: 'Recorded merges' })
    fireEvent.click(within(history).getByRole('button', { name: 'Undo' }))
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Undo' }))

    const conflicts = await screen.findByRole('list', { name: 'Undo conflicts' })
    expect(conflicts).toHaveTextContent('changed_since_operation')
    expect(screen.getByText('Undo refused: 1 row changed since this was recorded. Nothing was undone.')).toBeInTheDocument()
    expect(adminApi.undoMerge).toHaveBeenCalledWith('mf-1', false)
  })

  it('hides Undo for a manifest that is already undone and shows its state', async () => {
    vi.mocked(adminApi.listMerges).mockResolvedValue([{ ...MERGES[0], id: 'mf-9', state: 'undone' }])
    renderPage()

    const history = await screen.findByRole('list', { name: 'Recorded merges' })
    expect(within(history).queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(history).toHaveTextContent('Undone')
  })

  it('opens the token prompt before the merge confirm when no token is stored', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByLabelText('Target project')).toHaveValue('hippocampus (300)'))
    chooseOption('Source project', 'hippo-old (40)')
    fireEvent.click(screen.getByRole('button', { name: 'Preview merge' }))
    await screen.findByRole('region', { name: 'Merge preview' })

    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.mergeProjects).not.toHaveBeenCalled()
  })
})

describe('ProjectsPage Library links', () => {
  beforeEach(() => {
    vi.mocked(adminApi.listProjects).mockResolvedValue(PROJECTS)
    vi.mocked(adminApi.listMerges).mockResolvedValue([])
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('opens each project in the Library from its name and its memory count', async () => {
    renderPage()

    const nameLinks = await screen.findAllByRole('link', { name: 'Open hippocampus in the Library' })
    expect(nameLinks).toHaveLength(2)
    for (const link of nameLinks) {
      expect(link).toHaveAttribute('href', '/library?project=hash-hippo')
    }
    expect(nameLinks[1]).toHaveTextContent('300')
    for (const link of screen.getAllByRole('link', { name: 'Open hippo-old in the Library' })) {
      expect(link).toHaveAttribute('href', '/library?project=hash-old')
    }
  })

  it('keeps the rename control next to the project name', async () => {
    renderPage()

    await screen.findAllByRole('link', { name: 'Open hippocampus in the Library' })
    const rename = (await screen.findAllByRole('button', { name: 'Rename' }))[0]
    fireEvent.click(rename)
    expect(screen.getByRole('form', { name: 'Rename hippocampus' })).toBeInTheDocument()
    // Only the memory-count link stays while renaming; the name is an input.
    expect(screen.getAllByRole('link', { name: 'Open hippocampus in the Library' })).toHaveLength(1)
  })
})

/** A 24-character project hash, as the server writes one; the delete button needs one. */
const DELETABLE_HASH = 'a3f9c1d2e4b5a6f7c8d9e0f1'

const DELETE_PROJECTS: ProjectSummary[] = [
  { hash: DELETABLE_HASH, name: 'hippocampus', source: 'derived', count: 300, project_id: 'git:github.com/acme/hippocampus' },
  { hash: 'alice:global', name: 'alice (global)', source: 'alias', count: 4, project_id: null },
]

const DELETE_PREVIEW: ProjectDeletePreview = {
  project: { hash: DELETABLE_HASH, name: 'hippocampus', count: 300 },
  memories: 300,
  pinned: 2,
  pending_pins: 1,
  sample: [
    { id: 'm1', text_preview: 'Uses pnpm for installs' },
    { id: 'm2', text_preview: 'Prefers vitest' },
  ],
}

describe('ProjectsPage delete flow', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(adminApi.listProjects).mockResolvedValue(DELETE_PROJECTS)
    vi.mocked(adminApi.listMerges).mockResolvedValue([])
    vi.mocked(adminApi.previewProjectDelete).mockResolvedValue(DELETE_PREVIEW)
    vi.mocked(adminApi.deleteProject).mockResolvedValue({ manifest_id: 'mf-del', deleted: 300 })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  /** Clicks the row's Delete button and saves the token that the prompt asks for. */
  async function openDeleteDialog() {
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))
    fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))
    return screen.findByRole('alertdialog')
  }

  it('offers Delete only for a project hash, never for the global scope', async () => {
    renderPage()

    await screen.findAllByRole('link', { name: 'Open hippocampus in the Library' })
    expect(screen.getAllByRole('button', { name: 'Delete project…' })).toHaveLength(1)
  })

  it('asks for the token before the preview, then opens the dialog once it is saved', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))

    expect(screen.getByLabelText('Admin token')).toBeInTheDocument()
    expect(adminApi.previewProjectDelete).not.toHaveBeenCalled()

    const dialog = await openDeleteDialog()
    expect(adminApi.previewProjectDelete).toHaveBeenCalledWith(DELETABLE_HASH)
    expect(within(dialog).getByRole('heading', { name: 'Delete hippocampus?' })).toBeInTheDocument()
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('secret-token')
  })

  it('states the count, warns about pinned memories and lists the sample', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('This deletes 300 memories (2 pinned). It can be undone from Merge history.')).toBeInTheDocument()
    expect(within(dialog).getByText('2 pinned memories will stop being injected into sessions.')).toBeInTheDocument()
    const sample = within(dialog).getByRole('list', { name: 'Memories to delete' })
    expect(sample).toHaveTextContent('Uses pnpm for installs')
    expect(sample).toHaveTextContent('Prefers vitest')
  })

  it('leaves out the pinned warning when no memory is pinned', async () => {
    vi.mocked(adminApi.previewProjectDelete).mockResolvedValue({ ...DELETE_PREVIEW, pinned: 0, pending_pins: 0 })
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).queryByText(/will stop being injected/)).not.toBeInTheDocument()
  })

  it('keeps the confirm disabled until the exact project name is typed', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))

    const dialog = await screen.findByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: 'Delete 300 memories' })
    const field = within(dialog).getByLabelText('Type hippocampus to confirm')
    expect(confirm).toBeDisabled()

    fireEvent.change(field, { target: { value: 'Hippocampus' } })
    expect(confirm).toBeDisabled()

    fireEvent.change(field, { target: { value: 'hippocampus' } })
    expect(confirm).toBeEnabled()
  })

  it('deletes after the typed name, shows the result with a link to Merge history and reloads the list and history', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))
    const dialog = await screen.findByRole('alertdialog')
    // The page's own load plus one per merge picker, which all mount with the list.
    const listLoadsBefore = vi.mocked(adminApi.listProjects).mock.calls.length
    const historyLoadsBefore = vi.mocked(adminApi.listMerges).mock.calls.length
    fireEvent.change(within(dialog).getByLabelText('Type hippocampus to confirm'), { target: { value: 'hippocampus' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 300 memories' }))

    const result = await screen.findByRole('status')
    expect(result).toHaveTextContent('Deleted 300 memories. Undo from Merge history.')
    expect(within(result).getByRole('link', { name: 'Merge history' })).toHaveAttribute('href', '#merge-history')
    expect(document.getElementById('merge-history')).not.toBeNull()
    expect(adminApi.deleteProject).toHaveBeenCalledWith(DELETABLE_HASH, 'hippocampus')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(vi.mocked(adminApi.listProjects).mock.calls.length).toBeGreaterThan(listLoadsBefore))
    expect(vi.mocked(adminApi.listMerges).mock.calls.length).toBeGreaterThan(historyLoadsBefore)
  })

  it('asks for the token again when the server rejects it, and sends nothing else', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.deleteProject).mockRejectedValue(new ApiError('Request failed', 401, { detail: 'invalid admin token' }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.change(within(dialog).getByLabelText('Type hippocampus to confirm'), { target: { value: 'hippocampus' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 300 memories' }))

    expect(await screen.findByLabelText('Admin token')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Admin token rejected. Enter the correct admin token to delete the project.')
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('shows the server reason when the global scope refuses the delete', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.deleteProject).mockRejectedValue(new ApiError('Request failed', 409, { detail: 'global scope cannot be deleted' }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.change(within(dialog).getByLabelText('Type hippocampus to confirm'), { target: { value: 'hippocampus' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 300 memories' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('global scope cannot be deleted')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('says the project is gone when the preview is not found', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'secret-token')
    vi.mocked(adminApi.previewProjectDelete).mockRejectedValue(new ApiError('Request failed', 404, { detail: 'not found' }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('This project no longer exists. Reload the list.')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.deleteProject).not.toHaveBeenCalled()
  })
})
