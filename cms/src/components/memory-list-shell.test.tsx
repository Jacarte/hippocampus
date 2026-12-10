import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
// `setupFiles` is runtime-only, so TS language services do not see the
// `toBeInTheDocument` type augmentation unless the augmenting module is
// imported here directly.
import '@testing-library/jest-dom/vitest'

import { AppShell } from './app-shell.tsx'
import { MemoryListShell } from './memory-list-shell.tsx'
import type { PinnedFilter } from '../lib/api/types.ts'
import type { AdminMemoryListResponse, AdminMemorySummary } from '../lib/api/types.ts'

// Stub every method on `adminApi`. The render-fidelity test only drives
// `listMemories`, but the component imports the whole surface and Vitest
// throws on undefined method calls, so the rest must be `vi.fn()` too.
vi.mock('../lib/api/admin.ts', () => ({
  adminApi: {
    listMemories: vi.fn(),
    getHealth: vi.fn(),
    listScopes: vi.fn(() => Promise.resolve({ users: [], agents: [], runs: [], projects: [] })),
    listProjects: vi.fn(() => Promise.resolve([])),
    getMemoryDetail: vi.fn(),
    createMemory: vi.fn(),
    updateMemory: vi.fn(),
    copyMemory: vi.fn(),
    setPinned: vi.fn(),
    recordVisit: vi.fn(),
    deleteMemory: vi.fn(),
    deleteEmptyMemories: vi.fn(),
  },
}))

import { adminApi } from '../lib/api/admin.ts'

const listMemoriesMock = vi.mocked(adminApi.listMemories)
const getHealthMock = vi.mocked(adminApi.getHealth)

describe('AppShell navigation', () => {
  beforeEach(() => {
    getHealthMock.mockReset()
    getHealthMock.mockReturnValue(new Promise(() => {}))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers the worklist, library, pins and add links without exposing index navigation', () => {
    render(
      <MemoryRouter>
        <AppShell />
      </MemoryRouter>,
    )

    const navigation = screen.getByRole('navigation', { name: 'Primary navigation' })
    expect(navigation).toHaveTextContent('Worklist')
    expect(navigation).toHaveTextContent('Library')
    expect(navigation).toHaveTextContent('Pins')
    expect(navigation).toHaveTextContent('Add')
    expect(navigation).not.toHaveTextContent('Index')
    expect(navigation).not.toHaveTextContent('Overview')
  })
})

/**
 * Render `MemoryListShell` inside a `MemoryRouter`.
 *
 * The card emits `<Link>` elements for Edit/Decay; a router context is
 * required because react-router-dom throws when a `<Link>` mounts outside a
 * router. Defaults to the `user`/`alice` scope so most tests can call
 * `renderShell()` with no arguments.
 *
 * `onTotalCount` is an opt-in prop: when a test supplies a `vi.fn()`, it is
 * forwarded to the shell so the caller can assert the count callback fires
 * with `response.total_items` from the same mocked list response that
 * renders the visible cards. Tests that do not care about the callback
 * (render-fidelity tests) simply omit the argument and the shell receives
 * `undefined`, matching production usage.
 *
 * @returns The result of `@testing-library/react`'s `render` (a container
 *   plus query helpers). Tests that need to remount (for example to assert
 *   across two scope combinations) destructure `unmount` and call it between
 *   renders — unlike `getQueriesForElement`, `screen` queries are
 *   container-global and do not need to be re-bound after a remount.
 */
function renderShell(
  scope: 'user' | 'agent' | 'run' = 'user',
  scopeId = 'alice',
  onTotalCount?: (count: number) => void,
  pinned?: PinnedFilter,
) {
  return render(
    <MemoryRouter>
      <MemoryListShell scope={scope} scopeId={scopeId} onTotalCount={onTotalCount} pinned={pinned} />
    </MemoryRouter>,
  )
}

/**
 * Build a single `AdminMemorySummary` with realistic defaults so tests can
 * override only the field under examination.
 *
 * The default scope/content/freshness triplet mirrors what the live backend
 * currently returns for the `user`/`alice` combination and exercises every
 * branch the card renders: a string `metadata.type` (for the type badge),
 * a well-formed `metadata.anchor` (for the anchor snippet), and a non-null
 * `freshness.created_at` (for the formatted date). Tests asserting the
 * null-metadata safe path override `metadata` to `null` and supply their
 * own `freshness.created_at`; the popularity block is included only because
 * the card renders the heat count, not because the tested fields need it.
 *
 * Note: this helper is intentionally NOT shared across test files — keeping
 * the fixture local makes the visible-fields assertion self-contained.
 */
function makeSummary(overrides: Partial<AdminMemorySummary> = {}): AdminMemorySummary {
  return {
    memory_id: 'mem-001',
    scope: 'user',
    scope_id: 'alice',
    content: 'Likes concise answers; dislikes fluff.',
    metadata: {
      type: 'stable-fact',
      anchor: { type: 'file', locator: 'src/middleware/auth.ts#L10-L40' },
    },
    popularity: { total_visits: 12, visit_ratio: 0.42 },
    freshness: {
      last_visited_at: '2024-03-15T10:00:00Z',
      never_visited: false,
      created_at: '2024-03-15T10:00:00Z',
      decay_half_life_days: 30,
      ttl_expires_at: null,
    },
    ...overrides,
  }
}

/**
 * Build a single-page `AdminMemoryListResponse` wrapping the provided
 * `items` array.
 *
 * `page_size` is locked to 20 (the value the component passes in its
 * `AdminMemoryFilters` payload), and `total_pages` is always 1 because the
 * render-fidelity test never exercises pagination — the count-callback and
 * pagination assertions belong to a separate test. Pass an empty `items`
 * array to assert the "no memories" empty-state branch in a future test.
 *
 * The optional `totalItems` override exists so tests that need to
 * distinguish "rows on this page" from "total in the system" (e.g. the
 * count-callback integration test) can hand-build a mismatch. When
 * omitted, `total_items` mirrors `items.length` — the realistic
 * single-page case the render-fidelity tests assert.
 */
function makeListResponse(
  items: AdminMemorySummary[],
  totalItems: number = items.length,
): AdminMemoryListResponse {
  return {
    items,
    page: 1,
    page_size: 20,
    total_items: totalItems,
    total_pages: 1,
  }
}

describe('MemoryListShell render fidelity', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders summary content, scope tag, type badge, anchor snippet, and created date from a populated response', async () => {
    const summary = makeSummary({
      memory_id: 'mem-router',
      scope: 'agent',
      scope_id: 'researcher',
      content: 'Uses TanStack Router for all new React projects.',
      metadata: {
        type: 'stable-fact',
        anchor: { type: 'file', locator: 'src/router/index.tsx#L1-L20' },
      },
      freshness: {
        last_visited_at: '2024-03-15T10:00:00Z',
        never_visited: false,
        created_at: '2024-03-15T10:00:00Z',
        decay_half_life_days: 30,
        ttl_expires_at: null,
      },
    })
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([summary]))

    renderShell('agent', 'researcher')

    // Scope tag — `a:` prefix for `agent` scope followed by the scope id.
    const scopeTag = await screen.findByText('a:researcher')
    expect(scopeTag).toBeInTheDocument()

    // Type badge — comes from `metadata.type` when present.
    const typeBadge = screen.getByText('stable-fact')
    expect(typeBadge).toBeInTheDocument()

    // Anchor snippet — emoji + `type:` + locator truncated to 30 chars.
    // The fixture locator is 30 chars long, so it renders in full.
    const anchorSnippet = screen.getByText(/file:\s*src\/router\/index\.tsx#L1-L20/)
    expect(anchorSnippet).toBeInTheDocument()

    // Summary content — verbatim text from the API response.
    const content = screen.getByText('Uses TanStack Router for all new React projects.')
    expect(content).toBeInTheDocument()

    // Created date — formatted as `dd/mm/yyyy` via `toLocaleDateString('en-GB', ...)`.
    // jsdom + Node share the ICU behavior for this en-GB format, so the exact
    // string is stable across runs.
    expect(screen.getByText('Created: 15/03/2024')).toBeInTheDocument()

    // Sanity: `listMemories` was called exactly once with the expected scope
    // filter so the test is asserting against the real mocked contract and
    // not a no-op render.
    await waitFor(() => {
      expect(listMemoriesMock).toHaveBeenCalledTimes(1)
    })
    const callArg = listMemoriesMock.mock.calls[0]?.[0]
    expect(callArg?.scope).toBe('agent')
    expect(callArg?.scopeId).toBe('researcher')
  })

  it('renders user scope as `u:` prefix and run scope as `r:` prefix', async () => {
    const userSummary = makeSummary({
      memory_id: 'mem-user',
      scope: 'user',
      scope_id: 'bob',
      content: 'Bob user-scope memory.',
      metadata: { type: 'procedure' },
      freshness: {
        last_visited_at: null,
        never_visited: true,
        created_at: '2024-04-01T08:30:00Z',
        decay_half_life_days: null,
        ttl_expires_at: null,
      },
    })
    const runSummary = makeSummary({
      memory_id: 'mem-run',
      scope: 'run',
      scope_id: 'run-2026-06-10',
      content: 'Run-scope memory.',
      metadata: { type: 'decision' },
      freshness: {
        last_visited_at: null,
        never_visited: true,
        created_at: '2024-05-20T12:00:00Z',
        decay_half_life_days: null,
        ttl_expires_at: null,
      },
    })

    listMemoriesMock
      .mockResolvedValueOnce(makeListResponse([userSummary]))
      .mockResolvedValueOnce(makeListResponse([runSummary]))

    const { unmount } = renderShell('user', 'bob')
    expect(await screen.findByText('u:bob')).toBeInTheDocument()
    expect(screen.getByText('procedure')).toBeInTheDocument()
    expect(screen.getByText('Bob user-scope memory.')).toBeInTheDocument()
    expect(screen.getByText('Created: 01/04/2024')).toBeInTheDocument()

    unmount()

    renderShell('run', 'run-2026-06-10')
    expect(await screen.findByText('r:run-2026-06-10')).toBeInTheDocument()
    expect(screen.getByText('decision')).toBeInTheDocument()
    expect(screen.getByText('Run-scope memory.')).toBeInTheDocument()
    expect(screen.getByText('Created: 20/05/2024')).toBeInTheDocument()
  })

  it('renders a card safely when metadata is null (no type badge, no anchor snippet)', async () => {
    const summary = makeSummary({
      memory_id: 'mem-nullmeta',
      scope: 'user',
      scope_id: 'carol',
      content: 'Memory row with null metadata.',
      metadata: null,
      freshness: {
        last_visited_at: null,
        never_visited: true,
        created_at: '2024-06-10T00:00:00Z',
        decay_half_life_days: null,
        ttl_expires_at: null,
      },
    })
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([summary]))

    renderShell('user', 'carol')

    // Content and scope tag still render from the non-metadata fields.
    const scopeTag = await screen.findByText('u:carol')
    expect(scopeTag).toBeInTheDocument()
    expect(screen.getByText('Memory row with null metadata.')).toBeInTheDocument()
    expect(screen.getByText('Created: 10/06/2024')).toBeInTheDocument()

    // No type badge — `metadata` is null so the optional chain falls through.
    expect(screen.queryByText('stable-fact')).not.toBeInTheDocument()

    // No anchor snippet — paperclip marker only appears when the anchor
    // object is well-formed (`type` + `locator` strings).
    expect(screen.queryByText(/file:/)).not.toBeInTheDocument()
  })
})

/**
 * Locks the count-callback ↔ grid-render integration contract.
 *
 * One `listMemories()` response drives both the visible cards and the
 * `onTotalCount` callback. The test mocks a response whose `items.length`
 * is 2 (so the grid renders) and whose `total_items` is 47 (deliberately
 * different) so the only way the assertion can pass is if the callback
 * reads `response.total_items` and not `response.items.length` or any
 * other derived value.
 */
describe('MemoryListShell count-to-grid integration', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('calls onTotalCount with response.total_items from the same response that renders cards', async () => {
    const onTotalCount = vi.fn()

    const first = makeSummary({
      memory_id: 'mem-count-1',
      scope: 'user',
      scope_id: 'dave',
      content: 'First card on the page.',
      metadata: { type: 'stable-fact' },
      freshness: {
        last_visited_at: '2024-07-01T09:00:00Z',
        never_visited: false,
        created_at: '2024-07-01T09:00:00Z',
        decay_half_life_days: 30,
        ttl_expires_at: null,
      },
    })
    const second = makeSummary({
      memory_id: 'mem-count-2',
      scope: 'user',
      scope_id: 'dave',
      content: 'Second card on the page.',
      metadata: { type: 'procedure' },
      freshness: {
        last_visited_at: null,
        never_visited: true,
        created_at: '2024-07-02T09:00:00Z',
        decay_half_life_days: null,
        ttl_expires_at: null,
      },
    })

    // `totalItems: 47` is deliberately not `items.length` (2) so the
    // callback assertion cannot pass by accident if the component ever
    // wires the count off the wrong field.
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([first, second], 47))

    renderShell('user', 'dave', onTotalCount)

    // Grid side: the same response must render both cards. A regression
    // where the callback fires but `setItems` is skipped (or the effect
    // short-circuits) would leave the grid empty and these lookups
    // would time out. The two cards share the `u:dave` scope tag, so we
    // assert the count via `findAllByText` (which `getByText` rejects as
    // ambiguous) and the unique content/type-badge per card.
    expect(await screen.findAllByText('u:dave')).toHaveLength(2)
    expect(screen.getByText('First card on the page.')).toBeInTheDocument()
    expect(screen.getByText('Second card on the page.')).toBeInTheDocument()
    expect(screen.getByText('stable-fact')).toBeInTheDocument()
    expect(screen.getByText('procedure')).toBeInTheDocument()

    // Callback side: `waitFor` is required because `onTotalCount` is
    // invoked from inside the `useEffect`'s `.then` after the mocked
    // promise resolves, which is asynchronous w.r.t. the initial render.
    await waitFor(() => {
      expect(onTotalCount).toHaveBeenCalledTimes(1)
    })
    expect(onTotalCount).toHaveBeenCalledWith(47)
  })
})

describe('MemoryListShell pin badge and pinned filter', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows a pinned badge for approved pins and a pending badge for pending pins, beside the type badge', async () => {
    const approved = makeSummary({
      memory_id: 'mem-approved',
      content: 'Approved pin.',
      metadata: { type: 'decision', pinned: true },
    })
    const pending = makeSummary({
      memory_id: 'mem-pending',
      content: 'Pending pin.',
      metadata: { type: 'procedure', pinned: 'pending' },
    })
    const plain = makeSummary({
      memory_id: 'mem-plain',
      content: 'Unpinned memory.',
      metadata: { type: 'stable-fact' },
    })
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([approved, pending, plain]))

    renderShell()

    const pinnedBadge = await screen.findByText('pinned')
    expect(pinnedBadge).toHaveClass('pin-tag')
    expect(pinnedBadge.previousElementSibling).toHaveTextContent('decision')

    const pendingBadge = screen.getByText('pending')
    expect(pendingBadge).toHaveClass('pin-tag', 'is-pending')
    expect(pendingBadge.previousElementSibling).toHaveTextContent('procedure')

    // Exactly two pin badges: the unpinned card must not get one.
    expect(screen.getAllByText(/^(pinned|pending)$/)).toHaveLength(2)
  })

  it('sends the pinned filter to the list endpoint and omits it when unset', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([]))

    const { unmount } = renderShell('user', 'alice', undefined, 'pending')
    await waitFor(() => {
      expect(listMemoriesMock).toHaveBeenCalledTimes(1)
    })
    expect(listMemoriesMock.mock.calls[0]?.[0]?.pinned).toBe('pending')
    unmount()

    renderShell('user', 'alice')
    await waitFor(() => {
      expect(listMemoriesMock).toHaveBeenCalledTimes(2)
    })
    expect(listMemoriesMock.mock.calls[1]?.[0]?.pinned).toBeUndefined()
  })
})


describe('MemoryListShell visit status', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the visit status on each library card beside the created date', async () => {
    const visited = makeSummary({
      memory_id: 'mem-visited',
      content: 'Visited recently.',
      freshness: {
        last_visited_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        never_visited: false,
        created_at: '2024-03-15T10:00:00Z',
        decay_half_life_days: 30,
        ttl_expires_at: null,
      },
    })
    const never = makeSummary({
      memory_id: 'mem-never',
      content: 'Never opened.',
      popularity: { total_visits: 0, visit_ratio: 0 },
      freshness: {
        last_visited_at: null,
        never_visited: true,
        created_at: '2024-03-15T10:00:00Z',
        decay_half_life_days: 30,
        ttl_expires_at: null,
      },
    })
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([visited, never]))

    renderShell()

    expect(await screen.findByText('Visited 2d ago')).toHaveClass('is-recent')
    expect(screen.getByText('Never visited')).toHaveClass('is-never')
  })
})

describe('MemoryListShell delete confirm', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    vi.mocked(adminApi.deleteMemory).mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('confirms a single delete before calling the API', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([makeSummary({ memory_id: 'mem-del', content: 'Delete me.' })]))
    vi.mocked(adminApi.deleteMemory).mockResolvedValue(undefined)

    renderShell()
    const card = within(await screen.findByRole('listitem'))
    fireEvent.click(card.getByRole('button', { name: 'Delete' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()

    fireEvent.click(card.getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete memory' }))

    await waitFor(() => {
      expect(adminApi.deleteMemory).toHaveBeenCalledWith('mem-del')
    })
  })

  it('confirms a bulk delete with the selected count', async () => {
    listMemoriesMock.mockResolvedValue(
      makeListResponse([makeSummary({ memory_id: 'mem-a' }), makeSummary({ memory_id: 'mem-b' })]),
    )
    vi.mocked(adminApi.deleteMemory).mockResolvedValue(undefined)

    renderShell()
    await screen.findAllByText('u:alice')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-a' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete (2)' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete 2 memories?' })
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2' }))
    await waitFor(() => {
      expect(adminApi.deleteMemory).toHaveBeenCalledTimes(2)
    })
  })
})

describe('MemoryListShell page-scoped selection and delete', () => {
  const PAGE_ONE = [makeSummary({ memory_id: 'mem-a' }), makeSummary({ memory_id: 'mem-b' })]
  const PAGE_TWO = [makeSummary({ memory_id: 'mem-c' })]

  function pagedResponse(page: number) {
    return {
      items: page === 1 ? PAGE_ONE : PAGE_TWO,
      page,
      page_size: 20,
      total_items: 3,
      total_pages: 2,
    }
  }

  beforeEach(() => {
    listMemoriesMock.mockReset()
    listMemoriesMock.mockImplementation((filters) => Promise.resolve(pagedResponse(filters.page ?? 1)))
    vi.mocked(adminApi.deleteMemory).mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('clears the selection when the page changes', async () => {
    renderShell()
    await screen.findByRole('checkbox', { name: 'Select memory mem-a' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-a' }))
    expect(screen.getByRole('button', { name: 'Delete (1)' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('checkbox', { name: 'Select memory mem-c' })

    expect(screen.queryByRole('button', { name: /^Delete \(/ })).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select memory mem-c' })).not.toBeChecked()
  })

  it('clears the selection when a filter changes', async () => {
    const { rerender } = renderShell()
    await screen.findAllByText('u:alice')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-a' }))
    expect(screen.getByRole('button', { name: 'Delete (1)' })).toBeInTheDocument()

    rerender(
      <MemoryRouter>
        <MemoryListShell scope="user" scopeId="alice" query="pnpm" />
      </MemoryRouter>,
    )

    await waitFor(() => expect(listMemoriesMock).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'pnpm', page: 1 })))
    await screen.findByRole('checkbox', { name: 'Select memory mem-a' })
    expect(screen.getByRole('checkbox', { name: 'Select memory mem-a' })).not.toBeChecked()
    expect(screen.queryByRole('button', { name: /^Delete \(/ })).not.toBeInTheDocument()
  })

  it('counts only the current page in the header checkbox', async () => {
    renderShell()
    await screen.findByRole('checkbox', { name: 'Select memory mem-a' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select every memory on this page' }))
    expect(screen.getByRole('checkbox', { name: 'Select every memory on this page' })).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('checkbox', { name: 'Select memory mem-c' })

    expect(screen.getByRole('checkbox', { name: 'Select every memory on this page' })).not.toBeChecked()
  })

  it('confirms the delete with the count of rows selected on this page', async () => {
    renderShell()
    await screen.findByRole('checkbox', { name: 'Select memory mem-a' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete (1)' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this memory?' })
    expect(within(dialog).getByRole('button', { name: 'Delete memory' })).toBeInTheDocument()
    expect(adminApi.deleteMemory).not.toHaveBeenCalled()
  })

  it('lists each failed row with its reason and keeps it selected', async () => {
    vi.mocked(adminApi.deleteMemory).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('row is locked'))
    renderShell()
    await screen.findByRole('checkbox', { name: 'Select memory mem-a' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-a' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory mem-b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete (2)' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete 2' }))

    expect(await screen.findByText('Deleted 1 of 2 memories. 1 failed; they stay selected.')).toBeInTheDocument()
    const failures = screen.getByRole('list', { name: 'Failed memories' })
    expect(within(failures).getByText('row is locked')).toBeInTheDocument()
    // The list reloads after a successful delete; the failed row comes back still selected.
    expect(await screen.findByRole('checkbox', { name: 'Select memory mem-b' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Delete (1)' })).toBeInTheDocument()
  })
})

describe('MemoryListShell pin controls', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    vi.mocked(adminApi.setPinned).mockReset()
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  function libraryRow(memoryId: string): HTMLElement {
    return screen.getByRole('checkbox', { name: `Select memory ${memoryId}` }).closest('li') as HTMLElement
  }

  it('labels the row pin action by state on every row', async () => {
    listMemoriesMock.mockResolvedValue(
      makeListResponse([
        makeSummary({ memory_id: 'lp-none', content: 'Plain.', metadata: { type: 'decision' } }),
        makeSummary({ memory_id: 'lp-on', content: 'Pinned.', metadata: { type: 'decision', pinned: true } }),
        makeSummary({ memory_id: 'lp-pend', content: 'Pending.', metadata: { type: 'decision', pinned: 'pending' } }),
      ]),
    )
    renderShell()
    await screen.findByText('Plain.')

    expect(within(libraryRow('lp-none')).getByRole('button', { name: 'Pin' })).toBeInTheDocument()
    expect(within(libraryRow('lp-on')).getByRole('button', { name: 'Unpin' })).toBeInTheDocument()
    expect(within(libraryRow('lp-pend')).getByRole('button', { name: 'Approve pin' })).toBeInTheDocument()
    expect(within(libraryRow('lp-pend')).getByRole('button', { name: 'Reject pin' })).toBeInTheDocument()
  })

  it('rejects a pending pin from its row, says so, and reloads the list', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock.mockResolvedValue(
      makeListResponse([makeSummary({ memory_id: 'lr-1', content: 'Pending.', metadata: { type: 'decision', pinned: 'pending' } })]),
    )
    vi.mocked(adminApi.setPinned).mockResolvedValue({} as never)
    renderShell()
    await screen.findByText('Pending.')

    fireEvent.click(within(libraryRow('lr-1')).getByRole('button', { name: 'Reject pin' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledWith('lr-1', 'reject'))
    expect(await screen.findByText('Rejected pin for memory lr-1.')).toBeInTheDocument()
    await waitFor(() => expect(listMemoriesMock).toHaveBeenCalledTimes(2))
  })

  it('resumes the row Pin once the admin token is saved', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([makeSummary({ memory_id: 'lt-1', content: 'Unpinned.', metadata: null })]))
    vi.mocked(adminApi.setPinned).mockResolvedValue({} as never)
    renderShell()
    await screen.findByText('Unpinned.')

    fireEvent.click(within(libraryRow('lt-1')).getByRole('button', { name: 'Pin' }))
    expect(adminApi.setPinned).not.toHaveBeenCalled()

    fireEvent.change(await screen.findByLabelText('Admin token'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledWith('lt-1', 'approve'))
  })

  it('pins the selection behind a neutral confirm, skips memories already pinned, and reports it', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock.mockResolvedValue(
      makeListResponse([
        makeSummary({ memory_id: 'lb-1', content: 'One.', metadata: null }),
        makeSummary({ memory_id: 'lb-2', content: 'Two.', metadata: { pinned: true } }),
        makeSummary({ memory_id: 'lb-3', content: 'Three.', metadata: { pinned: 'pending' } }),
      ]),
    )
    vi.mocked(adminApi.setPinned).mockResolvedValue({} as never)
    renderShell()
    await screen.findByText('One.')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lb-1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lb-2' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lb-3' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin (3)' }))

    const dialog = await screen.findByRole('alertdialog', { name: 'Pin 2 memories?' })
    expect(within(dialog).getByText(/Pinned memories are injected into every session\./)).toBeInTheDocument()
    expect(within(dialog).getByText(/1 already pinned memory is skipped\./)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin 2' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledTimes(2))
    expect(adminApi.setPinned).toHaveBeenNthCalledWith(1, 'lb-1', 'approve')
    expect(adminApi.setPinned).toHaveBeenNthCalledWith(2, 'lb-3', 'approve')
    expect(await screen.findByText('Pinned 2 of 2 memories. 1 already pinned, skipped.')).toBeInTheDocument()
  })

  it('keeps a failed bulk pin selected and names the failure', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock.mockResolvedValue(
      makeListResponse([makeSummary({ memory_id: 'lf-1', content: 'One.', metadata: null }), makeSummary({ memory_id: 'lf-2', content: 'Two.', metadata: null })]),
    )
    vi.mocked(adminApi.setPinned).mockResolvedValueOnce({} as never).mockRejectedValueOnce(new Error('row is locked'))
    renderShell()
    await screen.findByText('One.')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lf-1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lf-2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin (2)' }))
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Pin 2 memories?' })).getByRole('button', { name: 'Pin 2' }))

    expect(await screen.findByText('Pinned 1 of 2 memories. 1 failed; they stay selected.')).toBeInTheDocument()
    expect(screen.getByText('row is locked')).toBeInTheDocument()
    // The list reloads after a successful pin; wait for the rows before reading their selection.
    expect(await screen.findByRole('checkbox', { name: 'Select memory lf-2' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select memory lf-1' })).not.toBeChecked()
  })

  it('offers Unpin when every selected memory is already pinned', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock.mockResolvedValue(
      makeListResponse([
        makeSummary({ memory_id: 'lu-1', content: 'One.', metadata: { pinned: true } }),
        makeSummary({ memory_id: 'lu-2', content: 'Two.', metadata: { pinned: true } }),
      ]),
    )
    vi.mocked(adminApi.setPinned).mockResolvedValue({} as never)
    renderShell()
    await screen.findByText('One.')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lu-1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lu-2' }))
    expect(screen.queryByRole('button', { name: 'Pin (2)' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Unpin (2)' }))
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Unpin 2 memories?' })).getByRole('button', { name: 'Unpin 2' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledTimes(2))
    expect(adminApi.setPinned).toHaveBeenNthCalledWith(1, 'lu-1', 'unpin')
    expect(adminApi.setPinned).toHaveBeenNthCalledWith(2, 'lu-2', 'unpin')
  })

  it('asks for the admin token before a bulk pin and opens the confirm once it is saved', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([makeSummary({ memory_id: 'lk-1', content: 'One.', metadata: null })]))
    renderShell()
    await screen.findByText('One.')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select memory lk-1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pin (1)' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    fireEvent.change(await screen.findByLabelText('Admin token'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save token' }))

    expect(await screen.findByRole('alertdialog', { name: 'Pin 1 memory?' })).toBeInTheDocument()
    expect(adminApi.setPinned).not.toHaveBeenCalled()
  })
})

describe('MemoryListShell triage', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
  })

  it('offers Triage on every memory row of the library', async () => {
    listMemoriesMock.mockResolvedValueOnce(makeListResponse([makeSummary({ memory_id: 'mem-a' }), makeSummary({ memory_id: 'mem-b' })]))

    renderShell('agent', 'researcher')

    expect(await screen.findAllByRole('button', { name: 'Triage' })).toHaveLength(2)
  })
})

describe('MemoryListShell pinned groups', () => {
  beforeEach(() => {
    listMemoriesMock.mockReset()
    vi.mocked(adminApi.setPinned).mockReset()
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  function groupHeadings(): string[] {
    return screen.queryAllByRole('heading', { level: 3 }).map((heading) => heading.textContent ?? '')
  }

  function groupOf(title: string): HTMLElement {
    return screen.getByRole('heading', { name: title }).closest('.memory-group') as HTMLElement
  }

  it('asks for pinned_first and forwards the filters with it', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([makeSummary({ memory_id: 'pf-1', content: 'Filtered.' })]))
    render(
      <MemoryRouter>
        <MemoryListShell
          scope="user"
          scopeId="alice"
          query="pnpm"
          type="decision"
          project="hash-a"
          createdFrom="2026-12-01"
          createdTo="2026-12-10"
        />
      </MemoryRouter>,
    )
    await screen.findByText('Filtered.')

    expect(listMemoriesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pinnedFirst: true,
        query: 'pnpm',
        type: 'decision',
        project: 'hash-a',
        createdFrom: '2026-12-01',
        createdTo: '2026-12-10',
        page: 1,
      }),
    )
  })

  it('heads the pinned group with the total, then pending pins and other memories', async () => {
    listMemoriesMock.mockResolvedValue({
      ...makeListResponse([
        makeSummary({ memory_id: 'g-pin-1', content: 'Pinned one.', metadata: { type: 'decision', pinned: true } }),
        makeSummary({ memory_id: 'g-pin-2', content: 'Pinned two.', metadata: { type: 'decision', pinned: true } }),
        makeSummary({ memory_id: 'g-pend', content: 'Pending one.', metadata: { type: 'decision', pinned: 'pending' } }),
        makeSummary({ memory_id: 'g-other', content: 'Other one.', metadata: { type: 'decision' } }),
      ]),
      pinned_total: 5,
    })
    renderShell()
    await screen.findByText('Other one.')

    expect(groupHeadings()).toEqual(['Pinned (5)', 'Pending pins (1)', 'Other memories'])
    expect(groupOf('Pinned (5)')).toHaveTextContent('Pinned two.')
    expect(groupOf('Pending pins (1)')).toHaveTextContent('Pending one.')
    expect(groupOf('Other memories')).toHaveTextContent('Other one.')
  })

  it('renders no group header when pinned_total is zero', async () => {
    listMemoriesMock.mockResolvedValue({
      ...makeListResponse([makeSummary({ memory_id: 'z-1', content: 'Plain.', metadata: { type: 'decision' } })]),
      pinned_total: 0,
    })
    renderShell()
    await screen.findByText('Plain.')

    expect(groupHeadings()).toEqual([])
  })

  it('renders no group header from a server that does not send pinned_total', async () => {
    listMemoriesMock.mockResolvedValue(makeListResponse([makeSummary({ memory_id: 'o-1', content: 'Old server.', metadata: { pinned: true } })]))
    renderShell()
    await screen.findByText('Old server.')

    expect(groupHeadings()).toEqual([])
  })

  it('continues the pinned group on the next page without repeating its header', async () => {
    const pageOne = { ...makeListResponse([
      makeSummary({ memory_id: 'pg-1', content: 'Page one pin.', metadata: { pinned: true } }),
      makeSummary({ memory_id: 'pg-2', content: 'Page one pin two.', metadata: { pinned: true } }),
    ]), total_items: 22, total_pages: 2, pinned_total: 3 }
    const pageTwo = { ...makeListResponse([
      makeSummary({ memory_id: 'pg-3', content: 'Page two pin.', metadata: { pinned: true } }),
      makeSummary({ memory_id: 'pg-4', content: 'Page two other.', metadata: null }),
    ]), page: 2, total_items: 22, total_pages: 2, pinned_total: 3 }
    listMemoriesMock.mockImplementation((filters) => Promise.resolve(filters.page === 2 ? pageTwo : pageOne))
    renderShell()
    await screen.findByText('Page one pin.')
    expect(groupHeadings()).toEqual(['Pinned (3)'])

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    await screen.findByText('Page two other.')
    expect(screen.getByText('Page two pin.')).toBeInTheDocument()
    expect(groupHeadings()).toEqual(['Other memories'])
  })

  it('heads the other group on a page that starts it after a pinned page', async () => {
    const pageOne = { ...makeListResponse([makeSummary({ memory_id: 'hp-1', content: 'Only pin.', metadata: { pinned: true } })]), total_pages: 2, total_items: 21, pinned_total: 1 }
    const pageTwo = { ...makeListResponse([makeSummary({ memory_id: 'hp-2', content: 'First other.', metadata: null })]), page: 2, total_items: 21, total_pages: 2, pinned_total: 1 }
    listMemoriesMock.mockImplementation((filters) => Promise.resolve(filters.page === 2 ? pageTwo : pageOne))
    renderShell()
    await screen.findByText('Only pin.')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    await screen.findByText('First other.')
    expect(groupHeadings()).toEqual(['Other memories'])
  })

  it('moves a row into the pinned group after its Pin reloads the list', async () => {
    sessionStorage.setItem('hippocampus.adminToken', 'stored')
    listMemoriesMock
      .mockResolvedValueOnce({ ...makeListResponse([makeSummary({ memory_id: 'mv-1', content: 'Moving.', metadata: null })]), pinned_total: 0 })
      .mockResolvedValueOnce({
        ...makeListResponse([makeSummary({ memory_id: 'mv-1', content: 'Moving.', metadata: { pinned: true } })]),
        pinned_total: 1,
      })
    vi.mocked(adminApi.setPinned).mockResolvedValue({} as never)
    renderShell()
    await screen.findByText('Moving.')
    expect(groupHeadings()).toEqual([])

    fireEvent.click(within(screen.getByRole('checkbox', { name: 'Select memory mv-1' }).closest('li') as HTMLElement).getByRole('button', { name: 'Pin' }))

    await waitFor(() => expect(adminApi.setPinned).toHaveBeenCalledWith('mv-1', 'approve'))
    await waitFor(() => expect(groupHeadings()).toEqual(['Pinned (1)']))
    expect(groupOf('Pinned (1)')).toHaveTextContent('Moving.')
  })
})
